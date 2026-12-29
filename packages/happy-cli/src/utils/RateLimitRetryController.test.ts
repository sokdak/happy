import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentState } from '@/api/types';
import { RateLimitRetryController } from './RateLimitRetryController';
import type { RateLimitDetection } from './rateLimitRetry';

function createMockSession() {
    let state: AgentState = {};
    const rpcHandlers = new Map<string, (params: unknown) => Promise<unknown>>();
    const session = {
        updateAgentState: vi.fn((updater: (current: AgentState) => AgentState) => {
            state = updater(state);
            return Promise.resolve();
        }),
        rpcHandlerManager: {
            registerHandler: vi.fn((method: string, handler: (params: unknown) => Promise<unknown>) => {
                rpcHandlers.set(method, handler);
            }),
        },
    } as unknown as ApiSessionClient;
    return {
        session,
        getState: () => state,
        setState: (next: AgentState) => { state = next; },
        invokeRpc: async (method: string, params: unknown) => {
            const handler = rpcHandlers.get(method);
            if (!handler) throw new Error(`RPC ${method} not registered`);
            return await handler(params);
        },
    };
}

describe('RateLimitRetryController', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('auto-resumes after a multi-hour provider throttling window using chunked timers', async () => {
        const start = Date.parse('2026-12-29T05:00:00.000Z');
        vi.setSystemTime(start);
        const mock = createMockSession();
        const controller = new RateLimitRetryController(mock.session, { provider: 'agy' });

        const delayMs = 2 * 60 * 60 * 1_000 + 5_000; // 2h 0m 5s
        const detection: RateLimitDetection = {
            statusCode: 429,
            message: 'Shared Gemini weekly quota exceeded',
            retryAt: start + delayMs,
            retryAfterMs: delayMs,
            delaySource: 'provider',
        };

        const waitPromise = controller.waitForRetry(detection);
        expect(controller.isWaiting()).toBe(true);
        expect(mock.getState().rateLimitRetry).toMatchObject({
            statusCode: 429,
            status: 'waiting',
            attempt: 1,
            provider: 'agy',
            retryAt: start + delayMs,
            delaySource: 'provider',
        });

        // Still waiting 1 second before deadline.
        await vi.advanceTimersByTimeAsync(delayMs - 1_000);
        expect(controller.isWaiting()).toBe(true);

        // Auto-resumes once the throttling deadline passes.
        await vi.advanceTimersByTimeAsync(1_000);
        const outcome = await waitPromise;
        expect(outcome.kind).toBe('retry_auto');
        expect(controller.isWaiting()).toBe(false);
        expect(mock.getState().rateLimitRetry?.status).toBe('retrying');

        controller.resetAttempts();
        expect(mock.getState().rateLimitRetry).toBeUndefined();
    });

    it('triggers immediate retry via retry-rate-limit RPC with mode overrides and rejects stale ids', async () => {
        const start = Date.parse('2026-12-29T05:00:00.000Z');
        vi.setSystemTime(start);
        const mock = createMockSession();
        const controller = new RateLimitRetryController(mock.session, { provider: 'agy' });

        const waitPromise = controller.waitForRetry({
            statusCode: 429,
            message: 'Rate limited',
            retryAt: start + 120_000,
            retryAfterMs: 120_000,
            delaySource: 'provider',
        });

        const activeId = mock.getState().rateLimitRetry!.id;

        // Wrong id is ignored.
        const staleResp = await mock.invokeRpc('retry-rate-limit', { action: 'retry_now', id: 'wrong-id' });
        expect(staleResp).toEqual({ ok: false, status: 'not_found' });
        expect(controller.isWaiting()).toBe(true);

        // Matching id immediately triggers retry_now.
        const resp = await mock.invokeRpc('retry-rate-limit', {
            action: 'retry_now',
            id: activeId,
            model: 'Gemini Flash',
            effort: 'high',
        });
        expect(resp).toEqual({ ok: true, status: 'retrying' });

        const outcome = await waitPromise;
        expect(outcome).toEqual({
            kind: 'retry_now',
            id: activeId,
            modeOverrides: { model: 'Gemini Flash', effort: 'high', permissionMode: undefined },
        });
    });

    it('cancels pending retry via cancel RPC, user message, or abort signal', async () => {
        const start = Date.parse('2026-12-29T05:00:00.000Z');
        vi.setSystemTime(start);
        const mock = createMockSession();
        const controller = new RateLimitRetryController(mock.session, { provider: 'codex' });

        // 1. Cancel via RPC
        const wait1 = controller.waitForRetry({
            statusCode: 429,
            message: '429',
            retryAt: start + 60_000,
            retryAfterMs: 60_000,
            delaySource: 'provider',
        });
        const id1 = mock.getState().rateLimitRetry!.id;
        expect(await mock.invokeRpc('retry-rate-limit', { action: 'cancel', id: id1 }))
            .toEqual({ ok: true, status: 'cancelled' });
        expect(await wait1).toEqual({ kind: 'cancelled', reason: 'user_cancelled' });
        expect(mock.getState().rateLimitRetry).toBeUndefined();

        // 2. Cancel via incoming user message
        const wait2 = controller.waitForRetry({
            statusCode: 429,
            message: '429',
            retryAt: start + 60_000,
            retryAfterMs: 60_000,
            delaySource: 'provider',
        });
        controller.cancel('user_message');
        expect(await wait2).toEqual({ kind: 'cancelled', reason: 'user_message' });
        expect(mock.getState().rateLimitRetry).toBeUndefined();

        // 3. Cancel via AbortSignal
        const ac = new AbortController();
        const wait3 = controller.waitForRetry(
            { statusCode: 429, message: '429', retryAt: start + 60_000, retryAfterMs: 60_000, delaySource: 'provider' },
            { signal: ac.signal },
        );
        ac.abort();
        expect(await wait3).toEqual({ kind: 'cancelled', reason: 'abort' });
        expect(mock.getState().rateLimitRetry).toBeUndefined();
    });

    it('uses exponential fallback backoff, enforces max attempts, and re-publishes on session swap', async () => {
        const start = Date.parse('2026-12-29T05:00:00.000Z');
        vi.setSystemTime(start);
        const mock1 = createMockSession();
        const mock2 = createMockSession();
        const controller = new RateLimitRetryController(mock1.session, {
            provider: 'claude',
            maxConsecutiveAttempts: 2,
        });

        const fallbackDetection: RateLimitDetection = {
            statusCode: 429,
            message: 'Rate limited',
            retryAt: null,
            retryAfterMs: null,
            delaySource: 'fallback',
        };

        // Attempt 1: 30s fallback; swap session mid-wait and verify re-publish + RPC transfer.
        const w1 = controller.waitForRetry(fallbackDetection);
        expect(mock1.getState().rateLimitRetry?.retryAfterMs).toBe(30_000);
        controller.updateSession(mock2.session);
        expect(mock2.getState().rateLimitRetry?.retryAfterMs).toBe(30_000);
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await w1).kind).toBe('retry_auto');

        // Attempt 2: 60s fallback.
        const w2 = controller.waitForRetry(fallbackDetection);
        expect(mock2.getState().rateLimitRetry?.attempt).toBe(2);
        expect(mock2.getState().rateLimitRetry?.retryAfterMs).toBe(60_000);
        await vi.advanceTimersByTimeAsync(60_000);
        expect((await w2).kind).toBe('retry_auto');

        // Attempt 3 exceeds maxConsecutiveAttempts (2).
        const w3 = await controller.waitForRetry(fallbackDetection);
        expect(w3).toEqual({ kind: 'cancelled', reason: 'max_attempts' });
        expect(mock2.getState().rateLimitRetry).toBeUndefined();
    });

    it('clears orphaned rateLimitRetry state left by a previous CLI process', () => {
        const mock = createMockSession();
        mock.setState({
            rateLimitRetry: {
                id: 'orphaned-1',
                statusCode: 429,
                status: 'waiting',
                detectedAt: 1000,
                retryAt: 61000,
                retryAfterMs: 60000,
                attempt: 1,
            },
        });
        const controller = new RateLimitRetryController(mock.session, { provider: 'agy' });
        controller.resetOrphaned();
        expect(mock.getState().rateLimitRetry).toBeUndefined();
    });
});
