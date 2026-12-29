import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOfflineSessionStub, transferOfflineRegistrations } from '@/utils/offlineSessionStub';
import type { AgentMessage } from '@/agent/core/AgentBackend';
import type { SessionEvent } from '@slopus/happy-wire';

const fixture = vi.hoisted(() => {
  const listeners = new Set<(m: any) => void>();
  const calls: any[] = [];
  const rpc = new Map<string, (...args: any[]) => any>();
  const session: any = {
    rpcHandlerManager: { registerHandler: vi.fn((name, handler) => rpc.set(name, handler)) },
    sendSessionProtocolMessage: vi.fn(), sendSessionEvent: vi.fn(), keepAlive: vi.fn(),
    skipExistingMessages: vi.fn(), suppressNextArchiveSignal: vi.fn(),
    updateMetadata: vi.fn(), updateAgentState: vi.fn(), sendSessionDeath: vi.fn(), flush: vi.fn(), close: vi.fn(),
    onUserMessage: vi.fn((fn, onFile) => { session.user = fn; session.file = onFile; }),
    onFileEvent: vi.fn((fn) => { session.file = fn; }),
    pending: [] as Promise<any>[],
    trackAttachmentDownload: vi.fn((p) => session.pending.push(p)),
    drainAttachmentsForUserMessage: vi.fn(() => {
      const pending = session.pending; session.pending = []; return Promise.all(pending);
    }),
    downloadAndDecryptAttachment: vi.fn(),
    kill: undefined as undefined | (() => Promise<void>),
  };
  class FakeBackend {
    mode = 'default'; model = ''; effort = '';
    getSessionOptions = vi.fn(() => ({}));
    startSession = vi.fn(async () => ({ sessionId: 'acp-fixture' }));
    sendPrompt = vi.fn(async (_id: string, text: string, images: any[]) => {
      calls.push({ text, images, mode: this.mode, model: this.model, effort: this.effort });
      for (const fn of listeners) fn({ type: 'model-output', textDelta: 'Working' });
    });
    setPermissionMode(mode: string) { this.mode = mode; }
    setModel(model: string) { this.model = model; }
    setEffort(effort: string) { this.effort = effort; }
    onMessage(fn: (m: any) => void) { listeners.add(fn); }
    offMessage(fn: (m: any) => void) { listeners.delete(fn); }
    republishPausedQuestion = vi.fn(() => false);
    cancel = vi.fn(async () => {});
    dispose = vi.fn(async () => {});
  }
  return { createSession: vi.fn(async () => null), session, calls, rpc, listeners, reconnectResponse: undefined as any, initialSession: undefined as any, swap: undefined as any, backend: new FakeBackend(), FakeBackend };
});
vi.mock('./happyMcp', () => ({ AGY_TITLE_INSTRUCTION: 'title instruction', startAgyHappyMcp: vi.fn(async () => ({ mcpServers: [], stop: vi.fn() })) }));
vi.mock('@/api/api', () => ({ ApiClient: { create: async () => ({ getOrCreateMachine: vi.fn(), getOrCreateSession: fixture.createSession }) } }));
vi.mock('@/persistence', () => ({ readSettings: async () => ({ machineId: 'fixture' }) }));
vi.mock('@/daemon/run', () => ({ initialMachineMetadata: {} }));
vi.mock('@/utils/createSessionMetadata', () => ({ createSessionMetadata: () => ({ state: {}, metadata: {} }) }));
vi.mock('@/utils/setupOfflineReconnection', () => ({ setupOfflineReconnection: ({ onSessionSwap, response }: any) => { fixture.reconnectResponse = response; fixture.swap = onSessionSwap; return { session: fixture.initialSession ?? fixture.session }; } }));
vi.mock('@/daemon/controlClient', () => ({ notifyDaemonSessionStarted: vi.fn() }));
vi.mock('@/claude/registerKillSessionHandler', () => ({ registerKillSessionHandler: (_s: any, fn: any) => { fixture.session.kill = fn; } }));
vi.mock('./AgyAcpBackend', () => ({ AgyAcpBackend: fixture.FakeBackend, AgyCancelledError: class extends Error {} }));
vi.mock('./createBackend', () => ({ createAgyBackend: vi.fn(() => fixture.backend) }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));
vi.mock('ink', () => ({ render: vi.fn() }));
vi.mock('@/ui/ink/AgyDisplay', () => ({ AgyDisplay: () => null }));
vi.mock('@/utils/serverConnectionErrors', () => ({ connectionState: { setBackend: vi.fn() } }));
import { runAgy } from './runAgy';
import { startAgyHappyMcp } from './happyMcp';
import { createAgyBackend } from './createBackend';

let running: Promise<void> | undefined;
async function begin(options: Partial<Parameters<typeof runAgy>[0]> = {}) {
  running = runAgy({ credentials: {} as any, ...options });
  await vi.waitFor(() => expect(fixture.session.kill).toBeTypeOf('function'));
}
beforeEach(() => {
  vi.clearAllMocks(); fixture.calls.length = 0; fixture.session.pending = []; fixture.session.kill = undefined; fixture.rpc.clear(); fixture.initialSession = undefined; fixture.swap = undefined;
});
afterEach(async () => { await fixture.session.kill?.(); await running; expect(fixture.backend.dispose).toHaveBeenCalled(); running = undefined; vi.unstubAllEnvs(); });

function user(text: string, meta: Record<string, unknown> = {}) {
  fixture.session.user({ role: 'user', content: { type: 'text', text }, meta });
}

describe('Antigravity Happy runner integration', () => {
  it('marks unconfirmed background completion as failed, reports it once, and accepts the next request', async () => {
    await begin();
    fixture.backend.sendPrompt.mockImplementationOnce(async () => {
      const detail = 'Background work may still be running; completion is unconfirmed.';
      for (const fn of fixture.listeners) fn({ type: 'status', status: 'error', detail });
      throw new Error(detail);
    });
    user('background work');
    await vi.waitFor(() => expect(fixture.session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' }));
    const events = (): SessionEvent[] => fixture.session.sendSessionProtocolMessage.mock.calls.map(([e]: [any]) => e.ev);
    expect(events().filter(e => e.t === 'turn-end')).toEqual([{ t: 'turn-end', status: 'failed' }]);
    expect(events().filter(e => e.t === 'service')).toHaveLength(1);
    expect(fixture.session.sendSessionEvent.mock.calls.filter(([e]: [any]) => e.type === 'message')).toHaveLength(0);
    user('next request');
    await vi.waitFor(() => expect(events().filter(e => e.t === 'turn-end')).toHaveLength(2));
    expect(events().at(-1)).toMatchObject({ t: 'turn-end', status: 'completed' });
  });
  it('reattaches to the existing encrypted Happy session without creating or replaying messages', async () => {
    vi.stubEnv('HAPPY_AGY_RECONNECT_METADATA', JSON.stringify({ flavor: 'agy', agySessionId: 'existing-agy', effortLevel: 'high', summary: { text: 'Keep title' } }));
    const values = { SESSION_ID: 'existing-happy', ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), ENCRYPTION_VARIANT: 'dataKey', SEQ: '42', METADATA_VERSION: '3', AGENT_STATE_VERSION: '4' };
    for (const [key, value] of Object.entries(values)) vi.stubEnv(`HAPPY_RECONNECT_${key}`, value);
    await begin({ resumeSessionId: 'existing-agy', model: 'Gemini 4 Carbon', permissionMode: 'plan' });
    expect(fixture.createSession).not.toHaveBeenCalled();
    expect(fixture.reconnectResponse).toMatchObject({ id: 'existing-happy', metadata: { summary: { text: 'Keep title' } }, seq: 42, metadataVersion: 3, agentStateVersion: 4 });
    expect(fixture.session.skipExistingMessages).toHaveBeenCalledTimes(1);
    expect(fixture.session.suppressNextArchiveSignal).toHaveBeenCalledTimes(1);
    expect(createAgyBackend).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: 'existing-agy', model: 'Gemini 4 Carbon', permissionMode: 'plan' }));
    expect(fixture.calls).toHaveLength(0);
    user('continue');
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(1));
    expect(fixture.calls[0]).toMatchObject({ text: 'continue', model: 'Gemini 4 Carbon', mode: 'plan', effort: 'high' });
  });

  it('publishes explicit launch settings so the app can mirror the actual session', async () => {
    await begin({ model: 'Gemini 4 Argon', effort: 'high', permissionMode: 'plan' });
    expect(fixture.createSession).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({
      modelMode: 'Gemini 4 Argon', effortLevel: 'high', permissionMode: 'plan',
    }) }));
  });

  it('connects title MCP and instructions and stops its server on shutdown', async () => {
    await begin();
    expect(startAgyHappyMcp).toHaveBeenCalledTimes(1);
    expect(createAgyBackend).toHaveBeenCalledWith(expect.objectContaining({ mcpServers: [], initialPrompt: 'title instruction' }));
    const server = await vi.mocked(startAgyHappyMcp).mock.results[0].value;
    await fixture.session.kill(); await running;
    expect(server.stop).toHaveBeenCalledTimes(1);
  });

  it('keeps FIFO order, per-message images, and model/permission snapshots while downloads overlap', async () => {
    await begin();
    let complete!: (data: Uint8Array) => void;
    fixture.session.downloadAndDecryptAttachment.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    fixture.session.file({ content: { data: { ev: { ref: 'blob', name: 'image', size: 8, mimeType: 'image/jpeg' } } } });
    fixture.session.downloadAndDecryptAttachment.mockResolvedValueOnce(Buffer.from([255, 216, 255]));
    fixture.session.file({ content: { data: { ev: { ref: 'other-blob', name: 'second.jpg', size: 3 } } } });
    user('first with image', { model: 'Gemini 4 Argon', effort: 'high', permissionMode: 'acceptEdits' });
    user('second without image', { model: 'Gemini 4 Carbon', effort: 'low', permissionMode: 'default' });
    expect(fixture.calls).toHaveLength(0);
    complete(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(2));
    expect(fixture.calls[0]).toMatchObject({ text: 'first with image', mode: 'acceptEdits', model: 'Gemini 4 Argon', effort: 'high', images: [{ type: 'image', mimeType: 'image/png' }, { type: 'image', mimeType: 'image/jpeg' }] });
    expect(fixture.calls[1]).toMatchObject({ text: 'second without image', mode: 'default', model: 'Gemini 4 Carbon', effort: 'low', images: [] });
    expect(fixture.session.sendSessionProtocolMessage.mock.calls.map(([e]: [any]) => e.ev.t).filter((t: string) => t === 'turn-end')).toHaveLength(2);
  });

  it('reports failed attachments without running an incomplete prompt or blocking the next message', async () => {
    await begin();
    fixture.session.downloadAndDecryptAttachment.mockRejectedValueOnce(new Error('fixture failure'));
    fixture.session.file({ content: { data: { ev: { ref: 'blob', name: 'image', size: 8 } } } });
    user('with failed image');
    user('next message');
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(1));
    expect(fixture.calls[0].text).toBe('next message');
    expect(fixture.session.sendSessionEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', message: expect.stringContaining('attachment') }));
  });

  it('keeps Markdown intact across slow chunks and flushes before tools and at completion', async () => {
    await begin();
    let finish!: () => void;
    fixture.backend.sendPrompt.mockImplementationOnce(async () => {
      for (const fn of fixture.listeners) fn({ type: 'model-output', textDelta: '\n**Still' } satisfies AgentMessage);
      await new Promise(resolve => setTimeout(resolve, 600));
      for (const fn of fixture.listeners) fn({ type: 'model-output', textDelta: ' working**\n' } satisfies AgentMessage);
      for (const fn of fixture.listeners) fn({ type: 'tool-call', callId: 'read', toolName: 'Read', args: { file_path: '/work/a' } } satisfies AgentMessage);
      for (const fn of fixture.listeners) fn({ type: 'model-output', textDelta: '```ts\nconst answer = ' } satisfies AgentMessage);
      await new Promise<void>(resolve => { finish = resolve; });
      for (const fn of fixture.listeners) fn({ type: 'model-output', textDelta: '42;\n```\n' } satisfies AgentMessage);
    });
    user('long turn');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'), { timeout: 2000 });
    const before: SessionEvent[] = fixture.session.sendSessionProtocolMessage.mock.calls.map(([e]: [any]) => e.ev);
    expect(before.filter(e => e.t === 'text')).toEqual([{ t: 'text', text: '\n**Still working**\n' }]);
    expect(before.at(-1)?.t).toBe('tool-call-start');
    finish();
    await vi.waitFor(() => expect(fixture.session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' }));
    const after: SessionEvent[] = fixture.session.sendSessionProtocolMessage.mock.calls.map(([e]: [any]) => e.ev);
    expect(after.filter(e => e.t === 'text')).toEqual([
      { t: 'text', text: '\n**Still working**\n' },
      { t: 'text', text: '```ts\nconst answer = 42;\n```\n' },
    ]);
    expect(after.at(-1)?.t).toBe('turn-end');
  });
  it('starts offline and routes messages transferred during reconnection through the real session', async () => {
    const stub = createOfflineSessionStub('fixture');
    fixture.initialSession = stub;
    await begin();
    // Registering the real client can synchronously deliver pending messages.
    fixture.session.onUserMessage.mockImplementationOnce((fn: any) => {
      fixture.session.user = fn;
      fn({ role: 'user', content: { type: 'text', text: 'received during reconnect' } });
    });
    transferOfflineRegistrations(stub, fixture.session);
    fixture.swap(fixture.session);
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(1));
    expect(fixture.calls[0].text).toBe('received during reconnect');
  });

  it('publishes ACP options with the native ID after an offline session reconnects', async () => {
    fixture.initialSession = createOfflineSessionStub('fixture');
    const options = { models: [{ code: 'a', value: 'Gemini A' }], operatingModes: [{ code: 'plan', value: 'Plan' }], agyImageInput: false };
    fixture.backend.getSessionOptions.mockReturnValueOnce(options);
    await begin();
    for (const fn of fixture.listeners) fn({ type: 'event', name: 'agy_session_id', payload: 'native-id' });
    fixture.swap(fixture.session);
    const update = fixture.session.updateMetadata.mock.lastCall![0];
    expect(update({ summary: { text: 'title' }, models: [] })).toEqual({ summary: { text: 'title' }, ...options, agySessionId: 'native-id' });
  });

  it.each([true, false])('preserves the native session ID when ACP becomes ready before reconnection: %s', async (readyBeforeReconnect) => {
    fixture.initialSession = createOfflineSessionStub('fixture');
    await begin();
    const nativeReady = () => {
      for (const fn of fixture.listeners) fn({ type: 'event', name: 'agy_session_id', payload: 'native-offline' });
    };
    if (readyBeforeReconnect) nativeReady();
    fixture.swap(fixture.session);
    if (!readyBeforeReconnect) nativeReady();
    const updates = fixture.session.updateMetadata.mock.calls.map(([update]: [any]) => update({ summary: { text: 'Keep title' } }));
    expect(updates).toContainEqual({ agySessionId: 'native-offline', summary: { text: 'Keep title' } });
    user('continue after reconnection');
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(1));
  });

  it('delivers post-turn background tools and step-flushed text with valid turn IDs, resets keepAlive, and forwards post-turn abort', async () => {
    await begin();
    fixture.backend.sendPrompt.mockImplementationOnce(async () => {
      for (const fn of fixture.listeners) {
        fn({ type: 'tool-call', callId: 'bg-1', toolName: 'Bash', args: { command: 'python3 bg.py' } });
        fn({ type: 'model-output', textDelta: 'WAITING_INITIAL' });
        fn({ type: 'event', name: 'agy_step_complete', payload: null });
        fn({ type: 'status', status: 'error', detail: 'Background work may still be running; completion is unconfirmed.' });
      }
      throw new Error('Background work may still be running; completion is unconfirmed.');
    });

    user('run background');
    await vi.waitFor(() => expect(fixture.session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' }));

    const envelopes = (): any[] => fixture.session.sendSessionProtocolMessage.mock.calls.map(([e]: [any]) => e);
    const firstTurnId = envelopes()[0].turn;
    const bgStartCallId = envelopes().find(e => e.ev.t === 'tool-call-start').ev.call;

    // Simulate post-turn reactive wakeup events arriving after sendPrompt settled
    for (const fn of fixture.listeners) {
      fn({ type: 'status', status: 'running' });
      fn({ type: 'tool-result', callId: 'bg-1', toolName: 'Bash', result: null, isError: false });
      fn({ type: 'tool-call', callId: 'followup-1', toolName: 'Bash', args: { command: 'python3 followup.py' } });
      fn({ type: 'tool-result', callId: 'followup-1', toolName: 'Bash', result: null, isError: false });
      fn({ type: 'model-output', textDelta: '\n\nFINAL_VISIBLE' });
      fn({ type: 'event', name: 'agy_step_complete', payload: null });
    }

    const lateEnd = envelopes().find(e => e.ev.t === 'tool-call-end' && e.ev.call === bgStartCallId);
    expect(lateEnd).toBeDefined();
    expect(lateEnd.turn).toBe(firstTurnId);

    const finalText = envelopes().find(e => e.ev.t === 'text' && e.ev.text === '\n\nFINAL_VISIBLE');
    expect(finalText).toBeDefined();
    expect(finalText.turn).toBe(firstTurnId);
    expect(fixture.session.keepAlive).toHaveBeenLastCalledWith(false, 'remote');

    // Post-turn abort RPC still calls backend.cancel()
    await fixture.rpc.get('abort')?.();
    expect(fixture.backend.cancel).toHaveBeenCalledTimes(1);
  });

  it('publishes interactive request_user_input cards for onQuestion, queues submitted answers, distinguishes composer dismiss vs standalone cancel, and avoids startup state clobbering', async () => {
    let agentState: any = { completedCommunications: { historical: { kind: 'form', status: 'answered' } } };
    fixture.session.updateAgentState.mockImplementation((fn: any) => { agentState = fn(agentState); });
    await begin();
    // Startup must not blindly overwrite existing agentState before any question is asked
    expect(fixture.session.updateAgentState).not.toHaveBeenCalled();
    const backendOpts = vi.mocked(createAgyBackend).mock.calls[0][0];
    expect(backendOpts.onQuestion).toBeTypeOf('function');

    // Turn 1 emits introductory text and pauses on ask_question
    fixture.backend.sendPrompt.mockImplementationOnce(async (_id: string, text: string) => {
      fixture.calls.push({ text });
      for (const fn of fixture.listeners) {
        fn({ type: 'model-output', textDelta: 'Before asking:\n' });
      }
      backendOpts.onQuestion!('acp-ask-1', [{
        id: 'q_0',
        header: 'Question',
        question: '어느 HA를 확인하면 될까요?',
        options: [
          { label: '기존 HA (10.8.0.14)', description: '' },
          { label: 'Simba HA', description: '' },
        ],
      }], new AbortController().signal);
      for (const fn of fixture.listeners) {
        fn({ type: 'model-output', textDelta: '\n어느 HA를 확인하면 될까요?\n' });
      }
    });

    user('재실 오작동 확인해줘');
    await vi.waitFor(() => expect(fixture.session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' }));

    const envelopes = (): any[] => fixture.session.sendSessionProtocolMessage.mock.calls.map(([e]: [any]) => e);
    const introIdx = envelopes().findIndex(e => e.ev.t === 'text' && e.ev.text === 'Before asking:\n');
    const cardStartIdx = envelopes().findIndex(e => e.ev.t === 'tool-call-start' && e.ev.name === 'request_user_input');
    expect(introIdx).toBeGreaterThanOrEqual(0);
    expect(cardStartIdx).toBeGreaterThan(introIdx);
    const sessionCallId = envelopes()[cardStartIdx].ev.call;
    expect(agentState.communications?.[sessionCallId]).toBeDefined();
    expect(agentState.completedCommunications?.historical).toBeDefined();

    // Submit answer via communication RPC -> triggers Turn 2 without calling backend.cancel()
    await fixture.rpc.get('communication')!({
      id: sessionCallId,
      kind: 'form',
      status: 'answered',
      answers: { q_0: { options: ['기존 HA (10.8.0.14)'] } },
    });
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(2));
    expect(fixture.calls[1].text).toBe('기존 HA (10.8.0.14)');
    expect(fixture.backend.cancel).not.toHaveBeenCalled();

    // Second question answered via Composer text + automatic sessionCancelCommunication -> must NOT call backend.cancel()
    fixture.backend.sendPrompt.mockImplementationOnce(async (_id: string, text: string) => {
      fixture.calls.push({ text });
      backendOpts.onQuestion!('acp-ask-2', [{
        id: 'q_0',
        header: 'Question',
        question: '추가 확인?',
        options: [{ label: '예', description: '' }, { label: '아니오', description: '' }],
      }], new AbortController().signal);
    });
    user('두 번째 질문');
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(3));
    const secondCard = envelopes().filter(e => e.ev.t === 'tool-call-start' && e.ev.name === 'request_user_input').at(-1)!;

    user('직접 타이핑한 답변');
    await fixture.rpc.get('communication')!({
      id: secondCard.ev.call,
      kind: 'form',
      status: 'cancelled',
    });
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(4));
    expect(fixture.calls[3].text).toBe('직접 타이핑한 답변');
    expect(fixture.backend.cancel).not.toHaveBeenCalled();

    // Third question: failed attachment on Composer message leaves card live so subsequent card answer still runs,
    // and abort RPC drops any queued signal-aborted card answer
    const thirdController = new AbortController();
    fixture.backend.sendPrompt.mockImplementationOnce(async (_id: string, text: string) => {
      fixture.calls.push({ text });
      backendOpts.onQuestion!('acp-ask-3', [{
        id: 'q_0',
        header: 'Question',
        question: '재시도 질문?',
        options: [{ label: 'Option A', description: '' }, { label: 'Option B', description: '' }],
      }], thirdController.signal);
    });
    user('세 번째 질문');
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(5));
    const thirdCard = envelopes().filter(e => e.ev.t === 'tool-call-start' && e.ev.name === 'request_user_input').at(-1)!;

    // Real Composer sends message AND dismisses the pending card; when attachment fails, republishPausedQuestion restores it!
    const republishedController = new AbortController();
    fixture.backend.republishPausedQuestion.mockImplementationOnce(() => {
      backendOpts.onQuestion!('acp-ask-3:retry:1', [{
        id: 'q_0',
        header: 'Question',
        question: '재시도 질문?',
        options: [{ label: 'Option A', description: '' }, { label: 'Option B', description: '' }],
      }], republishedController.signal);
      return true;
    });
    fixture.session.downloadAndDecryptAttachment.mockRejectedValueOnce(new Error('broken attachment'));
    fixture.session.file({ content: { data: { ev: { ref: 'bad', name: 'img.png', size: 4 } } } });
    user('failed composer reply');
    await fixture.rpc.get('communication')!({
      id: thirdCard.ev.call,
      kind: 'form',
      status: 'cancelled',
    });
    await vi.waitFor(() => expect(fixture.backend.republishPausedQuestion).toHaveBeenCalledTimes(1));
    const republishedCard = envelopes().filter(e => e.ev.t === 'tool-call-start' && e.ev.name === 'request_user_input').at(-1)!;
    expect(republishedCard.ev.call).not.toBe(thirdCard.ev.call);

    // Answering the republished card afterwards queues and executes Turn 6
    await fixture.rpc.get('communication')!({
      id: republishedCard.ev.call,
      kind: 'form',
      status: 'answered',
      answers: { q_0: { options: ['Option B'] } },
    });
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(6));
    expect(fixture.calls[5].text).toBe('Option B');
    expect(fixture.backend.cancel).not.toHaveBeenCalled();
  });

  it('auto-resumes after an in-band AGY 429 throttling window and clears rateLimitRetry state', async () => {
    let agentState: Record<string, any> = {};
    fixture.session.updateAgentState.mockImplementation((updater: (s: Record<string, any>) => Record<string, any>) => {
      agentState = updater(agentState);
    });

    await begin();
    const resetAtIso = new Date(Date.now() + 1_200).toISOString();
    fixture.backend.sendPrompt.mockImplementationOnce(async (_id: string, text: string) => {
      fixture.calls.push({ text, attempt: 1 });
      const errText = `request failed (code 429): {"error":{"code":"agy_subscription_share_exceeded","message":"Quota reached. It resets at ${resetAtIso}.","details":{"windows":[{"group":"gemini","kind":"weekly","resetAt":"${resetAtIso}"}]}}}`;
      for (const fn of fixture.listeners) fn({ type: 'model-output', textDelta: errText });
    });

    user('run the build');

    await vi.waitFor(() => expect(agentState.rateLimitRetry).toMatchObject({
      statusCode: 429,
      status: 'waiting',
      provider: 'agy',
      attempt: 1,
      delaySource: 'provider',
    }));
    expect(fixture.calls).toHaveLength(1);

    // Wait for automatic resumption after throttling window (+2s safety buffer).
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(2), { timeout: 6_000 });
    expect(fixture.calls[1].text).toBe('run the build');
    await vi.waitFor(() => expect(agentState.rateLimitRetry).toBeUndefined());
  });

  it('retries immediately on retry-rate-limit RPC and sends continuation prompt when tools already ran', async () => {
    let agentState: Record<string, any> = {};
    fixture.session.updateAgentState.mockImplementation((updater: (s: Record<string, any>) => Record<string, any>) => {
      agentState = updater(agentState);
    });

    await begin();
    fixture.backend.sendPrompt.mockImplementationOnce(async (_id: string, text: string) => {
      fixture.calls.push({ text, attempt: 1 });
      for (const fn of fixture.listeners) fn({ type: 'tool-call', callId: 'c1', toolName: 'Read', args: { file_path: 'a.ts' } });
      for (const fn of fixture.listeners) fn({ type: 'tool-result', callId: 'c1', toolName: 'Read', result: 'ok', isError: false });
      throw new Error('HTTP 429 Too Many Requests. Retry after 10 minutes.');
    });

    user('refactor a.ts');
    await vi.waitFor(() => expect(agentState.rateLimitRetry?.status).toBe('waiting'));
    const retryId = agentState.rateLimitRetry.id;

    const rpcResult = await fixture.rpc.get('retry-rate-limit')!({
      action: 'retry_now',
      id: retryId,
      model: 'Gemini Flash',
    });
    expect(rpcResult).toEqual({ ok: true, status: 'retrying' });

    await vi.waitFor(() => expect(fixture.calls).toHaveLength(2));
    expect(fixture.calls[1].text).toContain('Continue from where you left off');
    expect(fixture.calls[1].model).toBe('Gemini Flash');
    await vi.waitFor(() => expect(agentState.rateLimitRetry).toBeUndefined());
  });

  it('cancels pending 429 auto-retry when the user sends a fresh chat message', async () => {
    let agentState: Record<string, any> = {};
    fixture.session.updateAgentState.mockImplementation((updater: (s: Record<string, any>) => Record<string, any>) => {
      agentState = updater(agentState);
    });

    await begin();
    fixture.backend.sendPrompt.mockImplementationOnce(async (_id: string, text: string) => {
      fixture.calls.push({ text });
      throw new Error('HTTP 429 Too Many Requests. Retry after 5 minutes.');
    });

    user('first prompt');
    await vi.waitFor(() => expect(agentState.rateLimitRetry?.status).toBe('waiting'));

    user('different prompt instead');
    await vi.waitFor(() => expect(fixture.calls).toHaveLength(2));
    expect(fixture.calls[1].text).toBe('different prompt instead');
    await vi.waitFor(() => expect(agentState.rateLimitRetry).toBeUndefined());
  });

});
