import { randomUUID } from 'node:crypto';
import { AgentUserInputHandler } from '@/utils/AgentUserInputHandler';
import { createInterface } from 'node:readline';
import type { Metadata, AgentState, Session } from '@/api/types';
import type { PendingAttachment } from '@/utils/MessageQueue2';
import { acpPromptImages } from './promptImages';
import { join } from 'node:path';
import { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentMessage } from '@/agent/core';
import { AcpBackend, type AcpBackendOptions, type AcpPermissionHandler } from './AcpBackend';
import { DefaultTransport } from '@/agent/transport';
import { AcpSessionManager } from './AcpSessionManager';
import { createEnvelope, type SessionEnvelope } from '@slopus/happy-wire';
import { logger } from '@/ui/logger';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { RateLimitRetryController } from '@/utils/RateLimitRetryController';
import {
  detectRateLimitFromAssistantText,
  detectRateLimitFromError,
  RATE_LIMIT_CONTINUATION_PROMPT,
  type RateLimitDetection,
} from '@/utils/rateLimitRetry';
import { hashObject } from '@/utils/deterministicJson';
import { Credentials, readSettings } from '@/persistence';
import { initialMachineMetadata } from '@/daemon/run';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { encodeBase64 } from '@/api/encryption';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { projectPath } from '@/projectPath';
import { BasePermissionHandler, type PermissionResult } from '@/utils/BasePermissionHandler';
import { connectionState } from '@/utils/serverConnectionErrors';
import {
  extractConfigOptionsFromPayload,
  extractCurrentModeIdFromPayload,
  extractModeStateFromPayload,
  extractModelStateFromPayload,
  mergeAcpSessionConfigIntoMetadata,
} from './sessionConfigMetadata';
import type { ContentBlock, SessionConfigOption, SessionModeState, SessionModelState } from '@agentclientprotocol/sdk';

const TURN_TIMEOUT_MS = 5 * 60 * 1000;
const ACP_EVENT_PREVIEW_CHARS = 240;
const ACP_RAW_PREVIEW_CHARS = 2000;
const ACP_COLOR_RESET = '\u001b[0m';
const ACP_LOG_COLORS = {
  muted: '\u001b[90m',
  error: '\u001b[31m',
  incoming: '\u001b[32m',
  outgoing: '\u001b[34m',
  tool: '\u001b[38;5;208m',
} as const;

type AcpLogKind = keyof typeof ACP_LOG_COLORS;
type AcpFormattedLog = {
  kind: AcpLogKind;
  text: string;
};

function shouldUseColoredAcpLogs(): boolean {
  if (process.env.FORCE_COLOR === '0') {
    return false;
  }
  if (process.env.FORCE_COLOR !== undefined) {
    return true;
  }
  return process.stdout.isTTY === true || process.stderr.isTTY === true;
}

function formatAcpTime(date: Date = new Date()): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function colorizeAcpLine(kind: AcpLogKind, line: string): string {
  if (!shouldUseColoredAcpLogs()) {
    return line;
  }
  return `${ACP_LOG_COLORS[kind]}${line}${ACP_COLOR_RESET}`;
}

function logAcp(kind: AcpLogKind, message: string): void {
  const line = `[${formatAcpTime()}] ${message}`;
  console.log(colorizeAcpLine(kind, line));
}

function toSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncateForConsole(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit)}...`;
}

function formatUnknownForConsole(value: unknown, limit: number): string {
  let serialized = '';
  if (typeof value === 'string') {
    serialized = value;
  } else {
    try {
      serialized = JSON.stringify(value);
    } catch {
      serialized = String(value);
    }
  }
  return truncateForConsole(toSingleLine(serialized), limit);
}

function formatTextForConsole(text: string): string {
  return JSON.stringify(truncateForConsole(toSingleLine(text), ACP_EVENT_PREVIEW_CHARS));
}

function formatOptionalDetail(text: string | null | undefined, limit = ACP_EVENT_PREVIEW_CHARS): string {
  if (!text) {
    return '';
  }
  return ` - ${truncateForConsole(toSingleLine(text), limit)}`;
}

function extractThinkingText(payload: unknown): string {
  if (typeof payload === 'string') {
    return payload;
  }
  if (payload && typeof payload === 'object' && typeof (payload as { text?: unknown }).text === 'string') {
    return (payload as { text: string }).text;
  }
  return '';
}

function formatAcpMessageForFrontend(agentName: string, msg: AgentMessage, detailed: boolean): AcpFormattedLog | null {
  switch (msg.type) {
    case 'status':
      return null;
    case 'model-output': {
      const text = msg.textDelta ?? msg.fullText ?? '';
      return {
        kind: 'outgoing',
        text: `Outgoing message: ${formatTextForConsole(text)}`,
      };
    }
    case 'tool-call':
      return {
        kind: 'tool',
        text: `Tool: ${msg.toolName} started (callId=${msg.callId})`,
      };
    case 'tool-result':
      return {
        kind: 'tool',
        text: `Tool: ${msg.toolName} completed (callId=${msg.callId})`,
      };
    case 'permission-request':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing permission request from ${agentName}: id=${msg.id} reason=${msg.reason}`,
      };
    case 'permission-response':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing permission response from ${agentName}: id=${msg.id} approved=${msg.approved}`,
      };
    case 'fs-edit':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing fs edit from ${agentName}: description=${formatTextForConsole(msg.description)}`,
      };
    case 'terminal-output':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing terminal output from ${agentName}: text=${formatTextForConsole(msg.data)}`,
      };
    case 'event': {
      if (msg.name === 'thinking') {
        const thinkingText = extractThinkingText(msg.payload);
        return {
          kind: 'muted',
          text: `Thinking: ${formatTextForConsole(thinkingText)}`,
        };
      }
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing event from ${agentName}: name=${msg.name} payload=${formatUnknownForConsole(msg.payload, ACP_EVENT_PREVIEW_CHARS)}`,
      };
    }
    case 'token-count':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing token count from ${agentName}: data=${formatUnknownForConsole(msg, ACP_EVENT_PREVIEW_CHARS)}`,
      };
    case 'exec-approval-request':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing exec approval request from ${agentName}: callId=${msg.call_id}`,
      };
    case 'patch-apply-begin':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing patch apply begin from ${agentName}: callId=${msg.call_id} autoApproved=${msg.auto_approved === true}`,
      };
    case 'patch-apply-end':
      if (!detailed) {
        return null;
      }
      return {
        kind: 'muted',
        text: `Outgoing patch apply end from ${agentName}: callId=${msg.call_id} success=${msg.success}`,
      };
    default:
      return null;
  }
}

function formatEnvelopeForServerLog(agentName: string, envelope: SessionEnvelope): AcpFormattedLog {
  if (envelope.ev.t === 'text') {
    const thinkingPrefix = envelope.ev.thinking ? 'thinking' : 'text';
    return {
      kind: 'incoming',
      text: `Incoming ${thinkingPrefix} prompt for ${agentName}: ${formatUnknownForConsole(envelope.ev.text, ACP_EVENT_PREVIEW_CHARS)}`,
    };
  }
  if (envelope.ev.t === 'tool-call-start') {
    return {
      kind: 'tool',
      text: `Tool start sent to server from ${agentName}: tool=${envelope.ev.name} callId=${envelope.ev.call} args=${formatUnknownForConsole(envelope.ev.args, ACP_EVENT_PREVIEW_CHARS)}`,
    };
  }
  if (envelope.ev.t === 'tool-call-end') {
    return {
      kind: 'tool',
      text: `Tool end sent to server from ${agentName}: callId=${envelope.ev.call}`,
    };
  }
  if (envelope.ev.t === 'turn-start') {
    return {
      kind: 'incoming',
      text: `Incoming turn start for ${agentName}`,
    };
  }
  if (envelope.ev.t === 'turn-end') {
    return {
      kind: 'incoming',
      text: `Incoming turn end for ${agentName}: status=${envelope.ev.status}`,
    };
  }
  return {
    kind: 'incoming',
    text: `Incoming ${envelope.ev.t} for ${agentName}: ${formatUnknownForConsole(envelope.ev, ACP_EVENT_PREVIEW_CHARS)}`,
  };
}

type AcpSwitchMode = {
  permissionMode?: string;
  model?: string | null;
  effort?: string | null;
};

type AcpSelectableOption = {
  code: string;
  value: string;
};

type AcpConfigSelector = {
  configId: string;
  currentCode: string;
  options: AcpSelectableOption[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function isSelectValue(value: unknown): value is { value: string; name: string } {
  return isRecord(value) && typeof value.value === 'string' && typeof value.name === 'string';
}

function isSelectGroup(value: unknown): value is { options: unknown[] } {
  return isRecord(value) && Array.isArray(value.options);
}

function flattenSelectOptions(options: unknown): AcpSelectableOption[] {
  if (!Array.isArray(options)) {
    return [];
  }

  const flattened: AcpSelectableOption[] = [];

  for (const entry of options) {
    if (isSelectValue(entry)) {
      flattened.push({ code: entry.value, value: entry.name });
      continue;
    }
    if (isSelectGroup(entry)) {
      for (const grouped of entry.options) {
        if (!isSelectValue(grouped)) {
          continue;
        }
        flattened.push({ code: grouped.value, value: grouped.name });
      }
    }
  }

  return flattened;
}

function extractConfigSelector(
  configOptions: SessionConfigOption[],
  category: 'mode' | 'model' | 'thought_level',
): AcpConfigSelector | null {
  const optionMatchesCategory = (option: SessionConfigOption): boolean => {
    if (option.category) return option.category === category;
    // Some ACP providers omit category; fallback to id/name heuristics.
    const id = normalizeComparable(option.id);
    const name = normalizeComparable(option.name);
    if (category === 'thought_level') return id.includes('reasoning') || id.includes('effort') || id.includes('thought');
    if (category === 'model') {
      return id.includes('model') || name.includes('model');
    }
    return id.includes('mode') || id.includes('permission') || name.includes('mode') || name.includes('permission');
  };

  for (const option of configOptions) {
    if (option.type !== 'select' || !optionMatchesCategory(option)) {
      continue;
    }
    return {
      configId: option.id,
      currentCode: option.currentValue,
      options: flattenSelectOptions(option.options),
    };
  }
  return null;
}

function normalizeComparable(value: string): string {
  return value.trim().toLowerCase();
}

function resolveRequestedCode(options: AcpSelectableOption[], requested: string): string | null {
  for (const option of options) {
    if (option.code === requested || option.value === requested) {
      return option.code;
    }
  }

  const normalizedRequested = normalizeComparable(requested);
  for (const option of options) {
    if (normalizeComparable(option.code) === normalizedRequested || normalizeComparable(option.value) === normalizedRequested) {
      return option.code;
    }
  }

  return null;
}

function resolveRequestedLegacyModeCode(modes: SessionModeState, requested: string): string | null {
  for (const mode of modes.availableModes) {
    if (mode.id === requested || mode.name === requested) {
      return mode.id;
    }
  }

  const normalizedRequested = normalizeComparable(requested);
  for (const mode of modes.availableModes) {
    if (normalizeComparable(mode.id) === normalizedRequested || normalizeComparable(mode.name) === normalizedRequested) {
      return mode.id;
    }
  }

  return null;
}

function resolveRequestedLegacyModelCode(models: SessionModelState, requested: string): string | null {
  for (const model of models.availableModels) {
    if (model.modelId === requested || model.name === requested) {
      return model.modelId;
    }
  }

  const normalizedRequested = normalizeComparable(requested);
  for (const model of models.availableModels) {
    if (normalizeComparable(model.modelId) === normalizedRequested || normalizeComparable(model.name) === normalizedRequested) {
      return model.modelId;
    }
  }

  return null;
}

class GenericAcpPermissionHandler extends BasePermissionHandler implements AcpPermissionHandler {
  private readonly logPrefix: string;

  constructor(session: ApiSessionClient, agentName: string, private readonly resolveCallId: (id: string) => string = id => id) {
    super(session);
    this.logPrefix = `[${agentName}]`;
  }

  protected getLogPrefix(): string {
    return this.logPrefix;
  }

  async handleToolCall(toolCallId: string, toolName: string, input: unknown): Promise<PermissionResult> {
    toolCallId = this.resolveCallId(toolCallId);
    return new Promise<PermissionResult>((resolve, reject) => {
      this.pendingRequests.set(toolCallId, {
        resolve,
        reject,
        toolName,
        input,
      });
      this.addPendingRequestToState(toolCallId, toolName, input);
      logger.debug(`${this.logPrefix} Permission request sent for tool: ${toolName} (${toolCallId})`);
    });
  }
}

type PendingTurn = {
  resolve: () => void;
  reject: (err: Error) => void;
  timeout: NodeJS.Timeout;
};

function resolveSessionFlavor(agentName: string): 'gemini' | 'opencode' | 'acp' | 'deepseek' {
  if (agentName === 'deepseek') return 'deepseek';
  if (agentName === 'gemini') {
    return 'gemini';
  }
  if (agentName === 'opencode') {
    return 'opencode';
  }
  return 'acp';
}

export interface AcpRunnerBackend {
  startSession(): Promise<{ sessionId: string }>;
  sendPrompt(sessionId: string, prompt: string, images?: ContentBlock[]): Promise<void>;
  cancel(sessionId: string): Promise<void>;
  dispose(): Promise<void>;
  onMessage(handler: (message: AgentMessage) => void): void;
  offMessage?(handler: (message: AgentMessage) => void): void;
  setSessionConfigOption(id: string, value: string): Promise<boolean>;
  setSessionMode(mode: string): Promise<boolean>;
  setSessionModel(model: string): Promise<boolean>;
}

export interface AcpRunOptions {
  credentials: Credentials;
  agentName: string;
  command: string;
  args: string[];
  startedBy?: 'daemon' | 'terminal';
  verbose?: boolean;
  model?: string;
  effort?: string;
  permissionMode?: string;
  defaultModel?: string;
  defaultEffort?: string;
  backendFactory?: (options: AcpBackendOptions) => AcpRunnerBackend;
  reconnect?: (metadata: Metadata, state: AgentState) => Session | null;
  nativeSessionIdKey?: 'deepseekSessionId';
  responseCompletesTurn?: boolean;
  recoverPromptErrors?: boolean;
  preserveSessionOnExit?: boolean;
  interactive?: boolean;
  interactionTools?: boolean;
  normalizePermissionMode?: (mode: string) => string;
}

export async function runAcp(opts: AcpRunOptions): Promise<void> {
  const verbose = opts.verbose === true;
  const sessionTag = randomUUID();
  connectionState.setBackend(opts.agentName);

  const api = await ApiClient.create(opts.credentials);
  const settings = await readSettings();
  if (!settings?.machineId) {
    throw new Error('No machine ID found in settings');
  }

  await api.getOrCreateMachine({
    machineId: settings.machineId,
    metadata: initialMachineMetadata,
  });

  const { state, metadata } = createSessionMetadata({
    flavor: resolveSessionFlavor(opts.agentName),
    machineId: settings.machineId,
    startedBy: opts.startedBy,
    sandbox: opts.agentName === 'deepseek' ? undefined : settings.sandboxConfig,
  });
  const reconnect = opts.reconnect?.(metadata, state);
  if (reconnect?.metadata) Object.assign(metadata, reconnect.metadata);
  const response = reconnect ?? await api.getOrCreateSession({ tag: sessionTag, metadata, state });
  if (response) {
    logAcp('muted', `Happy Session ID: ${response.id}`);
  }

  let nativeSessionId: string | undefined;
  let inputReady = false;
  let userInputHandler: AgentUserInputHandler | undefined;
  let rateLimitRetry: RateLimitRetryController | undefined;
  let session: ApiSessionClient;
  let permissionHandler: GenericAcpPermissionHandler;
  const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
    api,
    sessionTag,
    metadata,
    state,
    response,
    onSessionSwap: (newSession) => {
      session = newSession;
      userInputHandler?.updateSession(newSession);
      rateLimitRetry?.updateSession(newSession);
      if (opts.nativeSessionIdKey && nativeSessionId) newSession.updateMetadata(current => ({ ...current, [opts.nativeSessionIdKey!]: nativeSessionId }));
      if (inputReady) bindInput(newSession);
      if (permissionHandler) {
        permissionHandler.updateSession(newSession);
      }
    },
  });
  session = initialSession;
  if (reconnect) {
    session.suppressNextArchiveSignal();
    session.skipExistingMessages();
    session.updateMetadata(current => ({ ...current, lifecycleState: 'running', archivedBy: undefined, archiveReason: undefined }));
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
      logger.debug('[acp] Failed to report session to daemon:', error);
    }
  }

  const sessionManager = new AcpSessionManager(opts.responseCompletesTurn ? { preserveTextWhitespace: true, forwardToolResults: true } : {});
  permissionHandler = new GenericAcpPermissionHandler(session, opts.agentName,
    opts.responseCompletesTurn ? id => sessionManager.resolveSessionCallId(id) : undefined);
  // Drop any permission requests left in agent state from a previous CLI
  // process that died while a tool prompt was open — see the matching
  // call in claudeRemoteLauncher for the full rationale.
  permissionHandler.reset('Previous CLI process exited before responding');
  const messageQueue = new MessageQueue2<AcpSwitchMode>((mode) => hashObject(mode));
  let currentPermissionMode = opts.permissionMode;
  let currentModel: string | null | undefined = opts.model;
  let currentEffort: string | null | undefined = opts.effort;
  let effortSelector: AcpConfigSelector | null = null;
  let modeSelector: AcpConfigSelector | null = null;
  let modelSelector: AcpConfigSelector | null = null;
  let legacyModes: SessionModeState | null = null;
  let legacyModels: SessionModelState | null = null;
  let sawSlashCommands = false;
  let sawModes = false;
  let sawModels = false;

  if (opts.interactionTools) {
    userInputHandler = new AgentUserInputHandler(session, () => sessionManager.getTurnId());
    userInputHandler.reset();
  }
  rateLimitRetry = new RateLimitRetryController(session, { provider: opts.agentName });
  if (reconnect) {
    rateLimitRetry.resetOrphaned();
  }
  const happyServer = await startHappyServer({
    get sessionId() { return session.sessionId; },
    sendClaudeSessionMessage: message => session.sendClaudeSessionMessage(message),
  }, opts.interactionTools ? {
    requestUserInput: (questions, signal) => userInputHandler!.handle({
      callId: randomUUID(), questions: questions.map(question => ({ ...question, options: question.options ?? null, isOther: question.isOther ?? true, isSecret: question.isSecret ?? false })), signal,
    }),
    updatePlan: async plan => {
      const call = randomUUID();
      const turn = sessionManager.getTurnId();
      const options = turn ? { turn } : {};
      session.sendSessionProtocolMessage(createEnvelope('agent', { t: 'tool-call-start', call,
        name: 'TodoWrite', title: 'Plan', description: 'Current task plan',
        args: { todos: plan.map(item => ({ content: item.step, status: item.status, activeForm: item.step })) } }, options));
      session.sendSessionProtocolMessage(createEnvelope('agent', { t: 'tool-call-end', call }, options));
      return { success: true };
    },
  } : {});
  const mcpServers = {
    happy: {
      command: process.execPath,
      args: [join(projectPath(), 'bin', 'happy-mcp.mjs'), '--url', happyServer.url, ...(opts.interactionTools ? ['--interactions'] : [])],
    },
  };

  const backend = (opts.backendFactory ?? (options => new AcpBackend(options)))({
    agentName: opts.agentName,
    cwd: process.cwd(),
    command: opts.command,
    args: opts.args,
    mcpServers,
    permissionHandler,
    transportHandler: new DefaultTransport(opts.agentName),
    verbose,
  });

  let thinking = false;
  let acpSessionId: string | null = null;
  let shouldExit = false;
  let abortController = new AbortController();
  let pendingTurn: PendingTurn | null = null;
  let errorReportedForCurrentTurn = false;
  let turnHadToolActivity = false;
  let turnLastTextSegment = '';
  let foregroundTurnRunning = false;

  const clearPendingTurn = (error?: Error) => {
    if (!pendingTurn) {
      return;
    }
    clearTimeout(pendingTurn.timeout);
    const current = pendingTurn;
    pendingTurn = null;
    if (error) {
      current.reject(error);
      return;
    }
    current.resolve();
  };

  const waitForTurnEnd = () => new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingTurn = null;
      reject(new Error(`Timed out waiting for ${opts.agentName} to finish the turn`));
    }, TURN_TIMEOUT_MS);
    pendingTurn = { resolve, reject, timeout };
  });

  const stopRunnerFromBackendStatus = (status: 'error' | 'stopped', detail?: string) => {
    const reason = detail
      ? `${opts.agentName} backend ${status}: ${detail}`
      : `${opts.agentName} backend ${status}`;
    logger.debug(`[${opts.agentName}] ${reason}; stopping ACP runner`);
    shouldExit = true;
    messageQueue.close();
    clearPendingTurn(new Error(reason));
  };

  const sendEnvelopes = (envelopes: SessionEnvelope[]) => {
    for (const envelope of envelopes) {
      if (verbose) {
        const formatted = formatEnvelopeForServerLog(opts.agentName, envelope);
        logAcp('muted', formatted.text);
      }
      session.sendSessionProtocolMessage(envelope);
      if (verbose) {
        logAcp('muted', `Incoming raw envelope for ${opts.agentName}: ${formatUnknownForConsole(envelope, ACP_RAW_PREVIEW_CHARS)}`);
      }
    }
  };

  const switchPermissionModeIfRequested = async (requestedMode: string): Promise<void> => {
    requestedMode = opts.normalizePermissionMode?.(requestedMode) ?? requestedMode;
    if (!requestedMode) {
      return;
    }

    if (modeSelector) {
      const resolved = resolveRequestedCode(modeSelector.options, requestedMode);
      if (!resolved) {
        if (opts.responseCompletesTurn) throw new Error(`Unsupported ${opts.agentName} permission mode: ${requestedMode}`);
        logger.debug(`[${opts.agentName}] Ignoring unknown ACP permission mode request: ${requestedMode}`);
        return;
      }
      if (resolved === modeSelector.currentCode) {
        return;
      }
      const switched = await backend.setSessionConfigOption(modeSelector.configId, resolved);
      if (switched) {
        modeSelector.currentCode = resolved;
        return;
      }
    }

    if (!legacyModes) {
      return;
    }

    const resolvedLegacyMode = resolveRequestedLegacyModeCode(legacyModes, requestedMode);
    if (!resolvedLegacyMode) {
      logger.debug(`[${opts.agentName}] Ignoring unknown ACP legacy mode request: ${requestedMode}`);
      return;
    }
    if (resolvedLegacyMode === legacyModes.currentModeId) {
      return;
    }

    const switched = await backend.setSessionMode(resolvedLegacyMode);
    if (switched) {
      legacyModes = {
        ...legacyModes,
        currentModeId: resolvedLegacyMode,
      };
    }
  };

  const switchModelIfRequested = async (requestedModel: string): Promise<void> => {
    if (!requestedModel) {
      return;
    }

    if (modelSelector) {
      const resolved = resolveRequestedCode(modelSelector.options, requestedModel);
      if (!resolved) {
        if (opts.responseCompletesTurn) throw new Error(`Unsupported ${opts.agentName} model: ${requestedModel}`);
        logger.debug(`[${opts.agentName}] Ignoring unknown ACP model request: ${requestedModel}`);
        return;
      }
      if (resolved === modelSelector.currentCode) {
        return;
      }
      const switched = await backend.setSessionConfigOption(modelSelector.configId, resolved);
      if (switched) {
        modelSelector.currentCode = resolved;
        return;
      }
    }

    if (!legacyModels) {
      return;
    }

    const resolvedLegacyModel = resolveRequestedLegacyModelCode(legacyModels, requestedModel);
    if (!resolvedLegacyModel) {
      logger.debug(`[${opts.agentName}] Ignoring unknown ACP legacy model request: ${requestedModel}`);
      return;
    }
    if (resolvedLegacyModel === legacyModels.currentModelId) {
      return;
    }

    const switched = await backend.setSessionModel(resolvedLegacyModel);
    if (switched) {
      legacyModels = {
        ...legacyModels,
        currentModelId: resolvedLegacyModel,
      };
    }
  };

  const switchEffortIfRequested = async (requested: string) => {
    if (!effortSelector) return;
    const value = resolveRequestedCode(effortSelector.options, requested);
    if (value === null) throw new Error(`Unsupported ${opts.agentName} reasoning effort: ${requested}`);
    if (value !== effortSelector.currentCode && !await backend.setSessionConfigOption(effortSelector.configId, value)) {
      throw new Error('Reasoning selection was refused');
    }
  };

  const onBackendMessage = (msg: AgentMessage) => {
    if (verbose) {
      logAcp('muted', `Outgoing raw backend message from ${opts.agentName}: ${formatUnknownForConsole(msg, ACP_RAW_PREVIEW_CHARS)}`);
    }

    if (msg.type === 'event' && msg.name === 'available_commands') {
      const commands = msg.payload as { name: string; description?: string }[];
      const commandNames = commands.map((c) => c.name);
      sawSlashCommands = commands.length > 0;
      if (verbose) {
        logAcp('muted', `Outgoing slash commands from ${opts.agentName} (${commands.length}):`);
        for (const command of commands) {
          logAcp('muted', `  /${command.name}${formatOptionalDetail(command.description, 160)}`);
        }
      }
      session.updateMetadata((currentMetadata) => ({
        ...currentMetadata,
        slashCommands: commandNames,
      }));
    }

    if (msg.type === 'event' && msg.name === 'config_options_update') {
      const configOptions = extractConfigOptionsFromPayload(msg.payload);
      if (configOptions) {
        if (verbose) {
          logAcp('muted', `Outgoing config options from ${opts.agentName} (${configOptions.length}):`);
          for (const option of configOptions) {
            if (option.type === 'select') {
              const optionValues = flattenSelectOptions(option.options);
              logAcp('muted', `  config=${option.id} category=${option.category ?? 'unknown'} current=${option.currentValue} options=${optionValues.length}`);
            } else {
              logAcp('muted', `  config=${option.id} type=${option.type} category=${option.category ?? 'unknown'}`);
            }
          }
        }

        modeSelector = extractConfigSelector(configOptions, 'mode');
        modelSelector = extractConfigSelector(configOptions, 'model');
        effortSelector = extractConfigSelector(configOptions, 'thought_level');
        currentPermissionMode ??= modeSelector?.currentCode;
        currentModel ??= modelSelector?.currentCode;
        currentEffort ??= effortSelector?.currentCode;
        if (verbose) {
          if (modeSelector) {
            sawModes = true;
            logAcp('muted', `Outgoing mode options from ${opts.agentName} (${modeSelector.options.length}), current=${modeSelector.currentCode}:`);
            for (const option of modeSelector.options) {
              logAcp('muted', `  mode=${option.code} label=${option.value}`);
            }
          } else {
            logAcp('muted', `Outgoing mode options from ${opts.agentName}: not reported in config options`);
          }
          if (modelSelector) {
            sawModels = true;
            logAcp('muted', `Outgoing model options from ${opts.agentName} (${modelSelector.options.length}), current=${modelSelector.currentCode}:`);
            for (const option of modelSelector.options) {
              logAcp('muted', `  model=${option.code} label=${option.value}`);
            }
          } else {
            logAcp('muted', `Outgoing model options from ${opts.agentName}: not reported in config options`);
          }
        }
        session.updateMetadata((currentMetadata) => {
          const next = Object.assign(mergeAcpSessionConfigIntoMetadata(currentMetadata, { configOptions }),
            opts.responseCompletesTurn ? { modelMode: modelSelector?.currentCode, effortLevel: effortSelector?.currentCode,
              permissionMode: modeSelector?.currentCode } : {});
          Object.assign(metadata, next);
          return next;
        });
      }
    }

    if (msg.type === 'event' && msg.name === 'modes_update') {
      const modes = extractModeStateFromPayload(msg.payload);
      if (modes) {
        legacyModes = modes;
        sawModes = true;
        if (verbose) {
          logAcp('muted', `Outgoing modes from ${opts.agentName} (${modes.availableModes.length}), current=${modes.currentModeId}:`);
          for (const mode of modes.availableModes) {
            logAcp('muted', `  mode=${mode.id} name=${mode.name}${formatOptionalDetail(mode.description, 160)}`);
          }
        }
        session.updateMetadata((currentMetadata) =>
          mergeAcpSessionConfigIntoMetadata(currentMetadata, { modes }),
        );
      }
    }

    if (msg.type === 'event' && msg.name === 'models_update') {
      const models = extractModelStateFromPayload(msg.payload);
      if (models) {
        legacyModels = models;
        sawModels = true;
        if (verbose) {
          logAcp('muted', `Outgoing models from ${opts.agentName} (${models.availableModels.length}), current=${models.currentModelId}:`);
          for (const model of models.availableModels) {
            logAcp('muted', `  model=${model.modelId} name=${model.name}`);
          }
        }
        session.updateMetadata((currentMetadata) =>
          mergeAcpSessionConfigIntoMetadata(currentMetadata, { models }),
        );
      }
    }

    if (msg.type === 'event' && msg.name === 'current_mode_update') {
      const currentModeId = extractCurrentModeIdFromPayload(msg.payload);
      if (currentModeId) {
        if (modeSelector) {
          modeSelector = {
            ...modeSelector,
            currentCode: currentModeId,
          };
        }
        if (legacyModes) {
          legacyModes = {
            ...legacyModes,
            currentModeId,
          };
        }
        session.updateMetadata((currentMetadata) =>
          mergeAcpSessionConfigIntoMetadata(currentMetadata, { currentModeId }),
        );
      }
    }

    if (msg.type === 'event' && msg.name === 'context_usage') {
      const usage = msg.payload as { used?: number; size?: number };
      if (Number.isSafeInteger(usage.used) && usage.used! >= 0 && Number.isSafeInteger(usage.size) && usage.size! > 0) {
        // ACP reports the next input context, not billable per-response output tokens.
        sendEnvelopes([createEnvelope('agent', { t: 'service', text: '' }, { usage: { input_tokens: usage.used!, output_tokens: 0, context_window: usage.size! } })]);
      }
    }

    if (msg.type === 'status') {
      const suffix = msg.detail ? `: ${msg.detail}` : '';
      const statusLine = `Status: ${msg.status}${suffix}`;
      logAcp('muted', statusLine);
      const nextThinking = msg.status === 'running';
      if (thinking !== nextThinking) {
        thinking = nextThinking;
        session.keepAlive(thinking, 'remote');
      }
      if (msg.status === 'idle') {
        clearPendingTurn();
      }
      if (msg.status === 'error' || msg.status === 'stopped') {
        stopRunnerFromBackendStatus(msg.status, msg.detail);
      }
    }

    if (msg.type === 'model-output' && msg.textDelta && foregroundTurnRunning) {
      turnLastTextSegment = `${turnLastTextSegment}${msg.textDelta}`.slice(-8_192);
    } else if (msg.type === 'tool-call' && foregroundTurnRunning) {
      turnHadToolActivity = true;
      turnLastTextSegment = '';
    }

    const frontendMessage = formatAcpMessageForFrontend(opts.agentName, msg, verbose);
    if (frontendMessage) {
      logAcp(frontendMessage.kind, frontendMessage.text);
    }

    const envelopes = sessionManager.mapMessage(msg);
    sendEnvelopes(envelopes);
    if (msg.type === 'status' && msg.status === 'error' && envelopes.length === 0) {
      session.sendSessionEvent({
        type: 'message',
        message: `${opts.agentName} error: ${msg.detail?.trim() || 'The agent stopped because of an unknown error.'}`,
      });
    }
    if (msg.type === 'status' && msg.status === 'error') {
      errorReportedForCurrentTurn = true;
    }
  };

  backend.onMessage(onBackendMessage);

  let enqueueTail = Promise.resolve();
  function bindInput(inputSession: ApiSessionClient) {
    inputSession.onFileEvent?.(message => {
      const file = message.content.data.ev;
      const download = inputSession.downloadAndDecryptAttachment(file.ref).then(data => {
        if (!data) throw new Error('ACP attachment could not be decrypted');
        return { data, mimeType: file.mimeType ?? '', name: file.name };
      });
      void download.catch(() => {});
      inputSession.trackAttachmentDownload(download);
    });
    inputSession.onUserMessage(message => {
      const attachments = inputSession.drainAttachmentsForUserMessage?.() ?? Promise.resolve([] as PendingAttachment[]);
      void attachments.catch(() => {});
      if (typeof message.meta?.permissionMode === 'string') currentPermissionMode = message.meta.permissionMode;
      if (message.meta?.hasOwnProperty('model')) currentModel = message.meta.model ?? opts.defaultModel ?? null;
      if (message.meta?.hasOwnProperty('effort')) currentEffort = message.meta.effort ?? opts.defaultEffort ?? null;
      const mode = { permissionMode: currentPermissionMode, model: currentModel, effort: currentEffort };
      enqueueTail = enqueueTail.then(async () => {
        const downloaded = await attachments;
        if (shouldExit || (!message.content.text && !downloaded.length)) return;
        rateLimitRetry?.cancel('user_message');
        messageQueue.push(message.content.text, mode, downloaded);
      }).catch(() => { if (!shouldExit) session.sendSessionEvent({ type: 'message', message: 'The attachment could not be received. Please send the message again.' }); });
    });
  }
  bindInput(session);
  inputReady = true;
  session.keepAlive(thinking, 'remote');

  const keepAliveInterval = setInterval(() => {
    session.keepAlive(thinking, 'remote');
  }, 2000);

  async function handleAbort() {
    rateLimitRetry?.cancel('abort');
    permissionHandler.abortAll();
    userInputHandler?.reset();
    try {
      if (acpSessionId) {
        await backend.cancel(acpSessionId);
      }
      permissionHandler.reset();
      abortController.abort();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Abort failed:`, error);
    } finally {
      abortController = new AbortController();
    }
  }

  const flushInterval = opts.responseCompletesTurn ? setInterval(() => sendEnvelopes(sessionManager.flushPendingText()), 50) : undefined;
  const terminal = opts.interactive ? createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY === true }) : undefined;
  terminal?.on('line', line => {
    if (line.trim()) messageQueue.push(line, { permissionMode: currentPermissionMode, model: currentModel, effort: currentEffort });
  });
  const stop = () => { shouldExit = true; messageQueue.close(); void handleAbort(); };
  terminal?.on('SIGINT', stop);
  terminal?.on('close', () => messageQueue.close());
  if (opts.interactive) { process.on('SIGINT', stop); process.on('SIGTERM', stop); }
  session.rpcHandlerManager.registerHandler('abort', handleAbort);
  registerKillSessionHandler(session, async () => {
    shouldExit = true;
    messageQueue.close();
    clearPendingTurn(new Error('Session terminated'));
    await handleAbort();
  });

  try {
    const started = await backend.startSession();
    acpSessionId = started.sessionId;
    if (opts.nativeSessionIdKey) {
      nativeSessionId = started.sessionId;
      metadata[opts.nativeSessionIdKey] = nativeSessionId;
      session.updateMetadata(current => ({ ...current, [opts.nativeSessionIdKey!]: nativeSessionId }));
      if (response) await notifyDaemonSessionStarted(response.id, metadata, {
        encryptionKey: encodeBase64(response.encryptionKey), encryptionVariant: response.encryptionVariant,
        seq: response.seq, metadataVersion: response.metadataVersion, agentStateVersion: response.agentStateVersion,
      }).catch(error => logger.debug('[acp] Failed to persist native session identity:', error));
    }
    if (verbose) {
      if (!sawSlashCommands) {
        logAcp('muted', `Outgoing slash commands from ${opts.agentName}: not reported yet`);
      }
      if (!sawModes) {
        logAcp('muted', `Outgoing modes from ${opts.agentName}: not reported yet`);
      }
      if (!sawModels) {
        logAcp('muted', `Outgoing models from ${opts.agentName}: not reported yet`);
      }
    }

    type QueuedAcpBatch = NonNullable<Awaited<ReturnType<typeof messageQueue.waitForMessagesAndGetAsString>>>;
    let pendingBatch: QueuedAcpBatch | null = null;

    while (!shouldExit) {
      let batch: QueuedAcpBatch | null = pendingBatch;
      pendingBatch = null;
      if (!batch) {
        const waitSignal = abortController.signal;
        batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
        if (!batch) {
          if (shouldExit) {
            break;
          }
          if (waitSignal.aborted) {
            continue;
          }
          break;
        }
      }

      if (!acpSessionId) {
        throw new Error('ACP session is not started');
      }

      logAcp('incoming', `Incoming prompt: ${formatUnknownForConsole(batch.message, ACP_EVENT_PREVIEW_CHARS)}`);
      rateLimitRetry.clearPublishedState();
      errorReportedForCurrentTurn = false;
      turnHadToolActivity = false;
      turnLastTextSegment = '';
      foregroundTurnRunning = true;
      let rateLimitDetection: RateLimitDetection | null = null;
      let turnCancelled = false;
      let turnFailed = false;
      sendEnvelopes(sessionManager.startTurn());
      const turnEnded = opts.responseCompletesTurn ? Promise.resolve() : waitForTurnEnd();
      void turnEnded.catch(() => {});
      try {
        if (typeof batch.mode.permissionMode === 'string' && batch.mode.permissionMode.length > 0) {
          await switchPermissionModeIfRequested(batch.mode.permissionMode);
        }
        if (typeof batch.mode.model === 'string' && batch.mode.model.length > 0) {
          await switchModelIfRequested(batch.mode.model);
        }
        if (typeof batch.mode.effort === 'string') await switchEffortIfRequested(batch.mode.effort);
        const images = batch.attachments?.length ? acpPromptImages(batch.attachments) : [];
        await backend.sendPrompt(acpSessionId, batch.message, images);
        await turnEnded;
        rateLimitDetection = detectRateLimitFromAssistantText(turnLastTextSegment);
        if (rateLimitDetection) {
          turnFailed = true;
          sendEnvelopes(sessionManager.endTurn('failed'));
          logAcp('error', `Prompt rate-limited (429) from ${opts.agentName}: ${rateLimitDetection.message}`);
        } else {
          sendEnvelopes(sessionManager.endTurn('completed'));
          if (verbose) {
            logAcp('muted', `Outgoing prompt completion from ${opts.agentName}`);
          }
        }
      } catch (error) {
        const cancelled = error instanceof Error && error.name === 'DeepSeekCancelledError';
        turnCancelled = cancelled;
        turnFailed = !cancelled;
        const detail = error instanceof Error ? error.message : String(error);
        if (!cancelled) {
          rateLimitDetection = detectRateLimitFromError(error);
        }
        if (!cancelled && !errorReportedForCurrentTurn) {
          session.sendSessionEvent({
            type: 'message',
            message: `${opts.agentName} error: ${detail}`,
          });
          errorReportedForCurrentTurn = true;
        }
        sendEnvelopes(sessionManager.endTurn(cancelled ? 'cancelled' : 'failed'));
        logAcp('error', `Prompt error from ${opts.agentName}: ${detail}`);
        clearPendingTurn(error instanceof Error ? error : new Error(String(error)));
        await turnEnded.catch(() => {});
        if (!rateLimitDetection && !opts.recoverPromptErrors) {
          session.sendSessionEvent({ type: 'ready' });
          throw error;
        }
      } finally {
        foregroundTurnRunning = false;
        if (opts.responseCompletesTurn) { thinking = false; session.keepAlive(false, 'remote'); userInputHandler?.reset(); }
      }

      if (rateLimitDetection && !turnCancelled && !shouldExit) {
        const outcome = await rateLimitRetry.waitForRetry(rateLimitDetection, {
          signal: abortController.signal,
        });
        if (shouldExit) break;
        if (outcome.kind === 'retry_auto' || outcome.kind === 'retry_now') {
          const overrides = outcome.kind === 'retry_now' ? outcome.modeOverrides : undefined;
          const nextMode: AcpSwitchMode = {
            permissionMode: overrides?.permissionMode ?? batch.mode.permissionMode,
            model: overrides?.model !== undefined ? overrides.model : batch.mode.model,
            effort: overrides?.effort !== undefined ? overrides.effort : batch.mode.effort,
          };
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
    rateLimitRetry?.cancel('shutdown');
    clearInterval(keepAliveInterval);
    if (flushInterval) clearInterval(flushInterval);
    terminal?.close();
    if (opts.interactive) { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
    reconnectionHandle?.cancel();
    clearPendingTurn(new Error('ACP runner shutting down'));

    try {
      permissionHandler.reset();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Failed to reset permission handler:`, error);
    }

    userInputHandler?.reset();
    backend.offMessage?.(onBackendMessage);
    await backend.dispose();

    try {
      happyServer.stop();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Failed to stop Happy MCP server:`, error);
    }

    try {
      session.updateMetadata((currentMetadata) => ({
        ...currentMetadata,
        lifecycleState: opts.preserveSessionOnExit ? 'running' : 'archived',
        lifecycleStateSince: Date.now(),
        archivedBy: opts.preserveSessionOnExit ? undefined : 'cli',
        archiveReason: opts.preserveSessionOnExit ? undefined : 'Session ended',
      }));
      session.sendSessionDeath();
      await session.flush();
      await session.close();
    } catch (error) {
      logger.debug(`[${opts.agentName}] Session close failed:`, error);
    }
  }
}
