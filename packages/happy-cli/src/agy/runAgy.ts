/**
 * Agy Session Runner
 *
 * Entry point for agy (Antigravity CLI) agent sessions, following the runOpenClaw.ts
 * pattern. The daemon spawns this as:
 *   `node dist/index.mjs agy --happy-starting-mode remote --started-by daemon`
 *
 * Uses persistent `agy acp` by default, with an explicit print-mode rollback switch.
 * Both adapters forward AgentMessage events through the existing Happy pipeline.
 */

import { agyReconnectSession } from './reconnect';
import { startAgyHappyMcp, AGY_TITLE_INSTRUCTION } from './happyMcp';
import { randomUUID } from 'node:crypto';
import React from 'react';
import { render, type Instance as InkInstance } from 'ink';
import { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import { AcpSessionManager } from '@/agent/acp/AcpSessionManager';
import type { SessionEnvelope } from '@slopus/happy-wire';
import { logger } from '@/ui/logger';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { AgentUserInputHandler } from '@/utils/AgentUserInputHandler';
import { RateLimitRetryController } from '@/utils/RateLimitRetryController';
import {
  detectRateLimitFromAssistantText,
  detectRateLimitFromError,
  RATE_LIMIT_CONTINUATION_PROMPT,
  type RateLimitDetection,
} from '@/utils/rateLimitRetry';
import type { Metadata, PermissionMode, UserMessage } from '@/api/types';
import { Credentials, readSettings } from '@/persistence';
import { initialMachineMetadata } from '@/daemon/run';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { encodeBase64 } from '@/api/encryption';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { connectionState } from '@/utils/serverConnectionErrors';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { AgyDisplay } from '@/ui/ink/AgyDisplay';
import type { AgentMessage } from '@/agent/core';
import { normalizeRemotePermissionMode } from '@/claude/utils/permissionMode';
import { AgyAcpBackend, AgyCancelledError } from './AgyAcpBackend';
import { createAgyBackend } from './createBackend';
import { AgyPermissionHandler } from './permissionHandler';
import { agyPromptImages } from './promptImages';
import { formatAgyQuestionAnswers, type AgyParsedQuestion } from './toolDisplay';
import {
  DEFAULT_AGY_MODEL,
  normalizeAgyEffort,
  resolveAgyModelName,
} from './constants';

export interface RunAgyOptions {
  credentials: Credentials;
  startedBy?: 'daemon' | 'terminal';
  verbose?: boolean;
  /** Explicit native ACP session to load; never inferred from workspace cache. */
  resumeSessionId?: string;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
}

export async function runAgy(opts: RunAgyOptions): Promise<void> {
  const verbose = opts.verbose === true;
  const sessionTag = randomUUID();
  connectionState.setBackend('agy');

  const log = (msg: string) => {
    logger.debug(`[agy] ${msg}`);
    if (verbose) {
      console.log(`[agy] ${msg}`);
    }
  };

  const api = await ApiClient.create(opts.credentials);
  const settings = await readSettings();
  if (!settings?.machineId) {
    throw new Error('No machine ID found in settings');
  }

  await api.getOrCreateMachine({
    machineId: settings.machineId,
    metadata: initialMachineMetadata,
  });

  const { state, metadata: initialMetadata } = createSessionMetadata({
    flavor: 'agy',
    machineId: settings.machineId,
    startedBy: opts.startedBy,
  });
  const transport = process.env.HAPPY_AGY_TRANSPORT ?? 'acp';
  const launchModes = {
    ...(opts.model ? { modelMode: opts.model } : {}),
    ...(opts.effort ? { effortLevel: normalizeAgyEffort(opts.effort) } : {}),
    ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
  };
  let metadata: Metadata = { ...initialMetadata, ...launchModes };
  if (transport === 'print') metadata.agyImageInput = false;
  let nativeSessionId = opts.resumeSessionId;
  let nativeOptions: Pick<Metadata, 'models' | 'operatingModes' | 'agyImageInput'> = {};
  function publishNativeSession(target: ApiSessionClient) {
    if (!nativeSessionId) return;
    const patch = { ...nativeOptions, agySessionId: nativeSessionId };
    target.updateMetadata(current => ({ ...current, ...patch }));
  }
  if (opts.resumeSessionId) metadata.agySessionId = opts.resumeSessionId;
  const reconnect = agyReconnectSession(metadata, state, opts.resumeSessionId);
  if (reconnect) metadata = reconnect.metadata;
  const response = reconnect ?? await api.getOrCreateSession({ tag: sessionTag, metadata, state });
  if (response) {
    log(`Happy Session ID: ${response.id}`);
  }

  let session: ApiSessionClient;
  let permissionHandler: AgyPermissionHandler | undefined;
  let userInputHandler: AgentUserInputHandler | undefined;
  let rateLimitRetry: RateLimitRetryController | undefined;
  let inputReady = false;
  const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
    api,
    sessionTag,
    metadata,
    state,
    response,
    onSessionSwap: (newSession) => {
      session = newSession;
      permissionHandler?.updateSession(newSession);
      userInputHandler?.updateSession(newSession);
      rateLimitRetry?.updateSession(newSession);
      // The offline stub discards metadata writes. Re-publish an ACP ID that
      // arrived before the real Happy session existed so this chat can resume.
      publishNativeSession(newSession);
      if (inputReady) bindInput(newSession);
    },
  });
  session = initialSession;
  if (reconnect) {
    session.suppressNextArchiveSignal();
    session.skipExistingMessages();
    session.updateMetadata(current => ({ ...current, ...launchModes, lifecycleState: 'running',
      lifecycleStateSince: Date.now(), archivedBy: undefined, archiveReason: undefined }));
  }

  if (response) {
    try {
      await notifyDaemonSessionStarted(response.id, metadata, {
        encryptionKey: encodeBase64(response.encryptionKey),
        encryptionVariant: response.encryptionVariant,
        seq: response.seq,
        metadataVersion: response.metadataVersion,
        agentStateVersion: response.agentStateVersion,
      });
    } catch (error) {
      logger.debug('[agy] Failed to report session to daemon:', error);
    }
  }

  const sessionManager = new AcpSessionManager({
    preserveTextWhitespace: true,
    forwardToolResults: true,
    allowPostTurnFollowups: true,
  });
  type TurnSettings = { model: string; effort: string; permissionMode: PermissionMode };
  const messageQueue = new MessageQueue2<TurnSettings>(JSON.stringify);
  let incomingPermissionMode: PermissionMode = normalizeRemotePermissionMode(metadata.permissionMode ?? undefined) ?? 'default';
  let enqueueTail = Promise.resolve();
  let shouldExit = false;
  let abortController = new AbortController();
  let thinking = false;
  let foregroundTurnRunning = false;
  let errorReportedForCurrentTurn = false;
  let turnHadToolActivity = false;
  let turnLastTextSegment = '';
  const queuedQuestionItems = new Set<object>();

  let selectedModel = metadata.modelMode ?? DEFAULT_AGY_MODEL;
  let selectedEffort = normalizeAgyEffort(metadata.effortLevel);
  let displayedModel = resolveAgyModelName(selectedModel, selectedEffort);

  permissionHandler = new AgyPermissionHandler(session);
  userInputHandler = new AgentUserInputHandler(
    session,
    () => sessionManager.getEffectiveTurnId(),
    () => sessionManager.nextEnvelopeTime(),
  );
  rateLimitRetry = new RateLimitRetryController(session, { provider: 'agy', log });
  if (reconnect) {
    rateLimitRetry.resetOrphaned();
  }
  const happyServer = transport === 'acp'
    ? await startAgyHappyMcp(() => session) : undefined;
  let backend: ReturnType<typeof createAgyBackend>;
  const handleAgyQuestion = (acpCallId: string, questions: AgyParsedQuestion[], signal: AbortSignal) => {
    sendEnvelopes(sessionManager.flushPendingText());
    const sessionCallId = sessionManager.resolveSessionCallId(acpCallId);
    const ttySummary = questions[0]?.question ? `Question: ${questions[0].question}` : 'Question';
    messageBuffer.addMessage(ttySummary, 'tool');
    void userInputHandler!.handle({
      callId: sessionCallId,
      questions: questions.map(question => ({
        ...question,
        options: question.options,
        isOther: question.isOther ?? true,
        isSecret: question.isSecret ?? false,
      })),
      signal,
    }).then((result) => {
      const formatted = formatAgyQuestionAnswers(questions, result.answers);
      if (!formatted || shouldExit || signal.aborted) return;
      const turnSettings: TurnSettings = {
        model: selectedModel,
        effort: selectedEffort,
        permissionMode: incomingPermissionMode,
      };
      enqueueTail = enqueueTail.then(() => {
        if (shouldExit || signal.aborted) return;
        messageBuffer.addMessage(formatted, 'user');
        messageQueue.push(formatted, turnSettings, [], signal);
        const pushed = messageQueue.queue.at(-1);
        if (pushed) {
          queuedQuestionItems.add(pushed);
          signal.addEventListener('abort', () => {
            queuedQuestionItems.delete(pushed);
            messageQueue.queue = messageQueue.queue.filter(item => item !== pushed);
          }, { once: true });
        }
      });
    }).catch((error) => {
      logger.debug('[agy] Question input handler failed:', error);
    });
  };
  try {
    backend = createAgyBackend({
      mcpServers: happyServer?.mcpServers,
      initialPrompt: happyServer ? AGY_TITLE_INSTRUCTION : undefined,
      cwd: process.cwd(),
      permissionMode: incomingPermissionMode,
      model: selectedModel,
      effort: selectedEffort,
      resumeSessionId: opts.resumeSessionId,
      requestPermission: (id, tool, input) =>
        permissionHandler!.handleToolCall(sessionManager.resolveSessionCallId(id), tool, input),
      resetPermissions: () => permissionHandler?.reset(),
      onQuestion: handleAgyQuestion,
      log,
    });
  } catch (error) {
    happyServer?.stop();
    reconnectionHandle?.cancel();
    throw error;
  }

  // Terminal UI (only with a real TTY; the daemon runs headless).
  const messageBuffer = new MessageBuffer();
  const loggedTtyTools = new Set<string>();
  const hasTTY = Boolean(process.stdout.isTTY && process.stdin.isTTY);
  let inkInstance: InkInstance | null = null;

  const sendEnvelopes = (envelopes: SessionEnvelope[]) => {
    for (const envelope of envelopes) {
      session.sendSessionProtocolMessage(envelope);
    }
  };

  const onBackendMessage = (msg: AgentMessage) => {
    if (verbose) {
      log(`Backend message: ${msg.type}`);
    }

    if (msg.type === 'event' && msg.name === 'agy_session_id' && typeof msg.payload === 'string') {
      const agySessionId = msg.payload;
      if (nativeSessionId && nativeSessionId !== agySessionId) {
        messageQueue.queue = messageQueue.queue.filter(item => !queuedQuestionItems.has(item));
        queuedQuestionItems.clear();
        if (userInputHandler?.hasPending()) userInputHandler.reset();
        sessionManager.resetSessionCallIds();
      }
      nativeSessionId = agySessionId;
      if (backend instanceof AgyAcpBackend) nativeOptions = backend.getSessionOptions();
      publishNativeSession(session);
    }

    if (msg.type === 'event' && msg.name === 'agy_step_complete' && !foregroundTurnRunning && thinking) {
      thinking = false;
      session.keepAlive(false, 'remote');
    }

    if (msg.type === 'model-output' && msg.textDelta) {
      if (foregroundTurnRunning) {
        turnLastTextSegment = `${turnLastTextSegment}${msg.textDelta}`.slice(-8_192);
      }
      messageBuffer.addMessage(msg.textDelta, 'assistant');
    } else if (msg.type === 'tool-call') {
      if (foregroundTurnRunning) {
        turnHadToolActivity = true;
        turnLastTextSegment = '';
      }
      const target =
        typeof msg.args.file_path === 'string'
          ? msg.args.file_path
          : typeof msg.args.command === 'string'
            ? msg.args.command
            : typeof msg.args.path === 'string'
              ? msg.args.path
              : typeof msg.args.pattern === 'string'
                ? msg.args.pattern
                : typeof msg.args.query === 'string'
                  ? msg.args.query
                  : typeof msg.args.url === 'string'
                    ? msg.args.url
                    : typeof msg.args.description === 'string'
                      ? msg.args.description
                      : '';
      const ttyLabel = target ? `${msg.toolName}: ${target}` : msg.toolName;
      const dedupeKey = `${msg.callId}:${ttyLabel}`;
      if (!loggedTtyTools.has(dedupeKey)) {
        loggedTtyTools.add(dedupeKey);
        messageBuffer.addMessage(ttyLabel, 'tool');
      }
    } else if (msg.type === 'status') {
      if (msg.status === 'idle' || msg.status === 'error') {
        loggedTtyTools.clear();
      }
      const nextThinking = msg.status === 'running';
      if (thinking !== nextThinking) {
        thinking = nextThinking;
        session.keepAlive(thinking, 'remote');
      }
      if (msg.status === 'error' && msg.detail) {
        messageBuffer.addMessage(`Error: ${msg.detail}`, 'status');
      }
    }

    const envelopes = sessionManager.mapMessage(msg);
    sendEnvelopes(envelopes);
    if (msg.type === 'status' && msg.status === 'error' && envelopes.length === 0) {
      session.sendSessionEvent({
        type: 'message',
        message: `Antigravity error: ${msg.detail?.trim() || 'The agent stopped because of an unknown error.'}`,
      });
    }
    if (msg.type === 'status' && msg.status === 'error') {
      errorReportedForCurrentTurn = true;
    }
  };

  backend.onMessage(onBackendMessage);

  if (hasTTY) {
    const DisplayComponent = () =>
      React.createElement(AgyDisplay, {
        messageBuffer,
        logPath: process.env.DEBUG ? logger.getLogPath() : undefined,
        currentModel: displayedModel,
        onExit: async () => {
          logger.debug('[agy] Exiting agent via Ctrl-C');
          await shutdown();
        },
      });

    inkInstance = render(React.createElement(DisplayComponent), {
      exitOnCtrlC: false,
      patchConsole: false,
    });
    messageBuffer.addMessage(`[MODEL:${displayedModel}]`, 'system');

    process.stdin.resume();
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.setEncoding('utf8');
  }

  function bindInput(inputSession: ApiSessionClient) {
    // Offline stubs have no input to drain. On swap, bind both callbacks on
    // the real client before it replays buffered file and text events.
    if (!inputSession.onFileEvent) return;
    inputSession.onUserMessage(message => receiveUserMessage(inputSession, message), message => {
      const file = message.content.data.ev;
      const download = inputSession.downloadAndDecryptAttachment(file.ref).then(data => {
        if (!data) throw new Error('Antigravity attachment could not be decrypted');
        return { data, mimeType: file.mimeType ?? '', name: file.name };
      });
      // Retain the rejection for this message, but prevent an unhandled rejection
      // if its paired user text has not arrived yet.
      void download.catch(() => {});
      inputSession.trackAttachmentDownload(download);
    });
  }
  function receiveUserMessage(inputSession: ApiSessionClient, message: UserMessage) {
    const attachmentPromise = inputSession.drainAttachmentsForUserMessage();
    void attachmentPromise.catch(() => {});
    if (message.meta?.permissionMode) {
      incomingPermissionMode = normalizeRemotePermissionMode(message.meta.permissionMode) ?? incomingPermissionMode;
    }
    if (message.meta?.model) selectedModel = message.meta.model;
    if (message.meta?.hasOwnProperty('effort')) selectedEffort = normalizeAgyEffort(message.meta.effort);
    const turnSettings: TurnSettings = { model: selectedModel, effort: selectedEffort, permissionMode: incomingPermissionMode };
    // Preserve message arrival order even when attachment downloads finish out of order.
    enqueueTail = enqueueTail.then(async () => {
      const attachments = await attachmentPromise;
      if (shouldExit || (!message.content.text && !attachments.length)) return;
      rateLimitRetry?.cancel('user_message');
      messageBuffer.addMessage(message.content.text, 'user');
      messageQueue.push(message.content.text, turnSettings, attachments);
    }).catch(() => {
      if (shouldExit) return;
      session.sendSessionEvent({ type: 'message', message: "Antigravity could not receive this message's attachment. Please send it again." });
      if (backend instanceof AgyAcpBackend) {
        backend.republishPausedQuestion();
      }
    });
  }

  bindInput(session);
  inputReady = true;
  session.keepAlive(thinking, 'remote');

  const keepAliveInterval = setInterval(() => {
    session.keepAlive(thinking, 'remote');
  }, 2000);
  // Each text envelope is a complete Markdown block in the app, not a delta.
  // Flush on tool/type boundaries and turn completion, as the Codex runner does.

  async function handleAbort() {
    log('Abort requested');
    rateLimitRetry?.cancel('abort');
    messageQueue.queue = messageQueue.queue.filter(item => !queuedQuestionItems.has(item));
    queuedQuestionItems.clear();
    userInputHandler?.reset();
    try {
      await backend.cancel();
    } catch (error) {
      logger.debug('[agy] Abort failed:', error);
    }
    if (!foregroundTurnRunning) {
      sendEnvelopes(sessionManager.flushPendingText());
    }
    thinking = false;
    session.keepAlive(false, 'remote');
    abortController.abort();
    abortController = new AbortController();
  }

  session.rpcHandlerManager.registerHandler('abort', handleAbort);
  let shutdownPromise: Promise<void> | undefined;
  function shutdown(): Promise<void> {
    if (!shutdownPromise) {
      shouldExit = true;
      messageQueue.close();
      shutdownPromise = (async () => {
        await handleAbort();
        await backend.dispose();
      })();
    }
    return shutdownPromise;
  }
  registerKillSessionHandler(session, shutdown);
  const onSignal = () => { void shutdown(); };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  try {
    await backend.startSession();
    log('Backend ready');

    type QueuedBatch = NonNullable<Awaited<ReturnType<typeof messageQueue.waitForMessagesAndGetAsString>>>;
    let pendingBatch: QueuedBatch | null = null;

    while (!shouldExit) {
      let batch: QueuedBatch | null = pendingBatch;
      pendingBatch = null;
      if (!batch) {
        const waitSignal = abortController.signal;
        batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
        if (!batch) {
          if (shouldExit) break;
          if (waitSignal.aborted) continue;
          break;
        }
      }
      if (batch.signal?.aborted) {
        continue;
      }

      log('Processing queued Antigravity turn');
      rateLimitRetry.clearPublishedState();
      backend.setModel(batch.mode.model);
      backend.setEffort(batch.mode.effort);
      backend.setPermissionMode(batch.mode.permissionMode);
      displayedModel = resolveAgyModelName(batch.mode.model, batch.mode.effort);
      if (hasTTY) messageBuffer.addMessage(`[MODEL:${displayedModel}]`, 'system');
      errorReportedForCurrentTurn = false;
      turnHadToolActivity = false;
      turnLastTextSegment = '';
      foregroundTurnRunning = true;
      let rateLimitDetection: RateLimitDetection | null = null;
      let turnCancelled = false;
      let turnFailed = false;
      sendEnvelopes(sessionManager.startTurn());
      try {
        if (backend instanceof AgyAcpBackend) {
          await backend.sendPrompt(process.cwd(), batch.message, agyPromptImages(batch.attachments ?? []), batch.signal);
        } else {
          if (batch.attachments?.length) throw new Error('Image input requires the ACP transport');
          await backend.sendPrompt(process.cwd(), batch.message);
        }
        rateLimitDetection = detectRateLimitFromAssistantText(turnLastTextSegment);
        if (rateLimitDetection) {
          turnFailed = true;
          log(`Turn rate-limited (429): ${rateLimitDetection.message}`);
          sendEnvelopes(sessionManager.endTurn('failed'));
        } else {
          sendEnvelopes(sessionManager.endTurn('completed'));
        }
      } catch (error) {
        if (error instanceof AgyCancelledError) {
          turnCancelled = true;
          sendEnvelopes(sessionManager.endTurn('cancelled'));
        } else {
          turnFailed = true;
          rateLimitDetection = detectRateLimitFromError(error);
          const msg = error instanceof Error ? error.message : String(error);
          if (!errorReportedForCurrentTurn) {
            session.sendSessionEvent({ type: 'message', message: `Antigravity error: ${msg}` });
            errorReportedForCurrentTurn = true;
          }
          log(`Turn ended: ${msg}`);
          sendEnvelopes(sessionManager.endTurn('failed'));
          if (!rateLimitDetection && backend instanceof AgyAcpBackend) {
            backend.republishPausedQuestion();
          }
        }
      } finally {
        foregroundTurnRunning = false;
      }
      thinking = false;
      session.keepAlive(false, 'remote');

      if (rateLimitDetection && !turnCancelled && !shouldExit) {
        const outcome = await rateLimitRetry.waitForRetry(rateLimitDetection, {
          signal: abortController.signal,
        });
        if (shouldExit) break;
        if (outcome.kind === 'retry_auto' || outcome.kind === 'retry_now') {
          const overrides = outcome.kind === 'retry_now' ? outcome.modeOverrides : undefined;
          const nextMode: TurnSettings = {
            model: overrides?.model ?? batch.mode.model,
            effort: normalizeAgyEffort(overrides?.effort !== undefined ? overrides.effort : batch.mode.effort),
            permissionMode: overrides?.permissionMode
              ? (normalizeRemotePermissionMode(overrides.permissionMode) ?? batch.mode.permissionMode)
              : batch.mode.permissionMode,
          };
          selectedModel = nextMode.model;
          selectedEffort = normalizeAgyEffort(nextMode.effort);
          incomingPermissionMode = nextMode.permissionMode;
          pendingBatch = turnHadToolActivity
            ? { ...batch, message: RATE_LIMIT_CONTINUATION_PROMPT, attachments: undefined, mode: nextMode }
            : { ...batch, mode: nextMode };
          session.sendSessionEvent({
            type: 'message',
            message: outcome.kind === 'retry_now'
              ? 'Retrying now after rate limit (429)...'
              : 'Rate limit (429) wait finished. Resuming automatically...',
          });
          continue;
        }
        if (outcome.reason === 'max_attempts') {
          session.sendSessionEvent({
            type: 'message',
            message: 'Rate limit (429) automatic retry limit reached. Send a message to try again.',
          });
        }
        session.sendSessionEvent({ type: 'ready' });
        continue;
      }

      if (!turnFailed && !turnCancelled) {
        rateLimitRetry.resetAttempts();
      }
      session.sendSessionEvent({ type: 'ready' });
    }
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    shouldExit = true;
    rateLimitRetry?.cancel('shutdown');
    messageQueue.close();
    sendEnvelopes(sessionManager.flushPendingText());
    if (userInputHandler?.hasPending()) userInputHandler.reset();
    permissionHandler?.reset();
    clearInterval(keepAliveInterval);
    reconnectionHandle?.cancel();

    backend.offMessage(onBackendMessage);
    try { await backend.dispose(); } finally { happyServer?.stop(); }
    inkInstance?.unmount();

    try {
      session.updateMetadata((currentMetadata) => ({
        ...currentMetadata,
        lifecycleState: 'archived',
        lifecycleStateSince: Date.now(),
        archivedBy: 'cli',
        archiveReason: 'Session ended',
      }));
      session.sendSessionDeath();
      await session.flush();
      await session.close();
    } catch (error) {
      logger.debug('[agy] Session close failed:', error);
    }
  }
}
