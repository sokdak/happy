import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentRateLimitRetry } from '@/api/types';
import { logger } from '@/ui/logger';
import {
    computeFallbackRetryDelayMs,
    MIN_RETRY_DELAY_MS,
    type RateLimitDetection,
} from './rateLimitRetry';

/** Maximum single setTimeout chunk to avoid 32-bit overflow and recover cleanly from OS sleep. */
const MAX_TIMER_CHUNK_MS = 60_000;
const DEFAULT_MAX_CONSECUTIVE_ATTEMPTS = 20;

const retryActionSchema = z.object({
    action: z.enum(['retry_now', 'cancel']),
    id: z.string().trim().min(1).optional(),
    model: z.string().nullish(),
    effort: z.string().nullish(),
    permissionMode: z.string().nullish(),
});

export type RateLimitRetryModeOverrides = {
    model?: string | null;
    effort?: string | null;
    permissionMode?: string | null;
};

export type RateLimitWaitOutcome =
    | { kind: 'retry_auto'; id: string }
    | { kind: 'retry_now'; id: string; modeOverrides?: RateLimitRetryModeOverrides }
    | { kind: 'cancelled'; reason: 'user_cancelled' | 'user_message' | 'abort' | 'shutdown' | 'max_attempts' };

export type RateLimitRetryControllerOptions = {
    provider: string;
    maxConsecutiveAttempts?: number;
    now?: () => number;
    onStateChange?: (state: AgentRateLimitRetry | null) => void;
    log?: (message: string) => void;
};

type ActiveWait = {
    id: string;
    state: AgentRateLimitRetry;
    timer: ReturnType<typeof setTimeout> | null;
    resolve: (outcome: RateLimitWaitOutcome) => void;
    cleanupSignal?: () => void;
};

/**
 * Coordinates HTTP 429 throttling waits, automatic resumption, and instant
 * manual retries via the `retry-rate-limit` session RPC.
 *
 * State is synced to `session.agentState.rateLimitRetry` so all connected web
 * and mobile clients display the same live banner and countdown, while the CLI
 * remains the authoritative timer owner so auto-resume works even if all UI
 * tabs are closed.
 */
export class RateLimitRetryController {
    private session: ApiSessionClient;
    private readonly provider: string;
    private readonly maxConsecutiveAttempts: number;
    private readonly now: () => number;
    private readonly onStateChange?: (state: AgentRateLimitRetry | null) => void;
    private readonly log: (message: string) => void;

    private activeWait: ActiveWait | null = null;
    private publishedState: AgentRateLimitRetry | null = null;
    private consecutiveAttempts = 0;

    constructor(session: ApiSessionClient, options: RateLimitRetryControllerOptions) {
        this.session = session;
        this.provider = options.provider;
        this.maxConsecutiveAttempts = options.maxConsecutiveAttempts ?? DEFAULT_MAX_CONSECUTIVE_ATTEMPTS;
        this.now = options.now ?? (() => Date.now());
        this.onStateChange = options.onStateChange;
        this.log = options.log ?? ((msg) => logger.debug(`[${this.provider}][rateLimit] ${msg}`));
        this.registerRpc();
    }

    isWaiting(): boolean {
        return this.activeWait !== null;
    }

    getState(): AgentRateLimitRetry | null {
        return this.publishedState;
    }

    updateSession(nextSession: ApiSessionClient): void {
        const changed = this.session !== nextSession;
        this.session = nextSession;
        this.registerRpc();
        if (changed && this.publishedState) {
            this.publishState(this.publishedState, true);
        }
    }

    /** Clears any orphaned rate-limit retry banner persisted by a dead CLI process. */
    resetOrphaned(): void {
        this.publishedState = null;
        this.safeUpdateAgentState((state) => {
            if (!state.rateLimitRetry) return state;
            const { rateLimitRetry: _removed, ...rest } = state;
            return rest;
        });
    }

    /** Resets consecutive retry counter after a turn completes without a 429. */
    resetAttempts(): void {
        this.consecutiveAttempts = 0;
        this.clearPublishedState();
    }

    /** Clears any active 'retrying' / 'waiting' state from agentState without touching attempt count. */
    clearPublishedState(): void {
        if (!this.publishedState) return;
        this.publishState(null);
    }

    /** Cancels an active wait when the user sends a fresh chat message, aborts, or exits. */
    cancel(reason: 'user_cancelled' | 'user_message' | 'abort' | 'shutdown'): boolean {
        if (!this.activeWait) {
            if (reason === 'user_message' || reason === 'abort' || reason === 'shutdown') {
                this.consecutiveAttempts = 0;
                this.clearPublishedState();
            }
            return false;
        }
        const wait = this.activeWait;
        this.activeWait = null;
        this.clearWaitTimer(wait);
        wait.cleanupSignal?.();
        this.consecutiveAttempts = 0;
        this.publishState(null);
        this.log(`Cancelled pending rate-limit retry (${reason})`);
        wait.resolve({ kind: 'cancelled', reason });
        return true;
    }

    /**
     * Publishes 429 retry state to the session and waits until either:
     * - the throttling window expires (`retry_auto`),
     * - the user clicks "Retry now" (`retry_now`), or
     * - the user cancels, aborts, sends a new message, or shuts down (`cancelled`).
     */
    waitForRetry(
        detection: RateLimitDetection,
        options: { signal?: AbortSignal } = {},
    ): Promise<RateLimitWaitOutcome> {
        // Cancel any stray prior wait defensively before scheduling a new one.
        if (this.activeWait) {
            this.cancel('abort');
        }

        if (options.signal?.aborted) {
            this.clearPublishedState();
            return Promise.resolve({ kind: 'cancelled', reason: 'abort' });
        }

        const nextAttempt = this.consecutiveAttempts + 1;
        if (nextAttempt > this.maxConsecutiveAttempts) {
            this.consecutiveAttempts = 0;
            this.clearPublishedState();
            this.log(`Reached max consecutive 429 retry attempts (${this.maxConsecutiveAttempts}); stopping auto-retry`);
            return Promise.resolve({ kind: 'cancelled', reason: 'max_attempts' });
        }

        this.consecutiveAttempts = nextAttempt;
        const detectedAt = this.now();
        const useProviderDelay =
            detection.delaySource === 'provider' &&
            detection.retryAt !== null &&
            detection.retryAfterMs !== null &&
            detection.retryAfterMs >= MIN_RETRY_DELAY_MS;
        const retryAfterMs = useProviderDelay
            ? detection.retryAfterMs!
            : computeFallbackRetryDelayMs(nextAttempt);
        const retryAt = useProviderDelay ? detection.retryAt! : detectedAt + retryAfterMs;
        const delaySource: 'provider' | 'fallback' = useProviderDelay ? 'provider' : 'fallback';
        const id = randomUUID();

        const state: AgentRateLimitRetry = {
            id,
            statusCode: detection.statusCode,
            status: 'waiting',
            detectedAt,
            retryAt,
            retryAfterMs,
            attempt: nextAttempt,
            provider: this.provider,
            message: detection.message,
            delaySource,
        };

        this.log(
            `Scheduled auto-retry #${nextAttempt} in ${Math.round(retryAfterMs / 1000)}s ` +
            `(source=${delaySource}, retryAt=${new Date(retryAt).toISOString()})`,
        );

        return new Promise<RateLimitWaitOutcome>((resolve) => {
            const wait: ActiveWait = {
                id,
                state,
                timer: null,
                resolve,
            };

            if (options.signal) {
                const onAbort = () => {
                    if (this.activeWait === wait) {
                        this.cancel('abort');
                    }
                };
                options.signal.addEventListener('abort', onAbort, { once: true });
                wait.cleanupSignal = () => options.signal?.removeEventListener('abort', onAbort);
            }

            this.activeWait = wait;
            this.publishState(state);
            this.armNextTimerChunk(wait);
        });
    }

    private armNextTimerChunk(wait: ActiveWait): void {
        if (this.activeWait !== wait) return;
        const remainingMs = wait.state.retryAt - this.now();
        if (remainingMs <= 0) {
            this.triggerAutoRetry(wait);
            return;
        }
        const chunkMs = Math.min(remainingMs, MAX_TIMER_CHUNK_MS);
        wait.timer = setTimeout(() => {
            wait.timer = null;
            this.armNextTimerChunk(wait);
        }, chunkMs);
    }

    private triggerAutoRetry(wait: ActiveWait): void {
        if (this.activeWait !== wait) return;
        this.activeWait = null;
        this.clearWaitTimer(wait);
        wait.cleanupSignal?.();
        const retryingState: AgentRateLimitRetry = { ...wait.state, status: 'retrying' };
        this.publishState(retryingState);
        this.log(`Throttling window elapsed; resuming automatically (attempt #${wait.state.attempt})`);
        wait.resolve({ kind: 'retry_auto', id: wait.id });
    }

    private triggerRetryNow(
        id: string | undefined,
        modeOverrides?: RateLimitRetryModeOverrides,
    ): { ok: boolean; status: 'retrying' | 'not_found' } {
        const wait = this.activeWait;
        if (!wait || (id && wait.id !== id)) {
            return { ok: false, status: 'not_found' };
        }
        this.activeWait = null;
        this.clearWaitTimer(wait);
        wait.cleanupSignal?.();
        const retryingState: AgentRateLimitRetry = { ...wait.state, status: 'retrying' };
        this.publishState(retryingState);
        this.log(`Retry now requested by user (attempt #${wait.state.attempt})`);
        wait.resolve({
            kind: 'retry_now',
            id: wait.id,
            ...(modeOverrides ? { modeOverrides } : {}),
        });
        return { ok: true, status: 'retrying' };
    }

    private registerRpc(): void {
        this.session.rpcHandlerManager?.registerHandler('retry-rate-limit', async (raw: unknown) => {
            const parsed = retryActionSchema.safeParse(raw);
            if (!parsed.success) {
                throw new Error('Invalid retry-rate-limit request');
            }
            const { action, id, model, effort, permissionMode } = parsed.data;
            if (action === 'cancel') {
                if (this.activeWait && id && this.activeWait.id !== id) {
                    return { ok: false, status: 'not_found' as const };
                }
                const cancelled = this.cancel('user_cancelled');
                return { ok: cancelled, status: cancelled ? ('cancelled' as const) : ('not_found' as const) };
            }
            const hasOverrides = model !== undefined || effort !== undefined || permissionMode !== undefined;
            return this.triggerRetryNow(
                id,
                hasOverrides ? { model, effort, permissionMode } : undefined,
            );
        });
    }

    private clearWaitTimer(wait: ActiveWait): void {
        if (wait.timer !== null) {
            clearTimeout(wait.timer);
            wait.timer = null;
        }
    }

    private publishState(next: AgentRateLimitRetry | null, force = false): void {
        if (!force && this.publishedState === null && next === null) {
            return;
        }
        this.publishedState = next;
        this.onStateChange?.(next);
        this.safeUpdateAgentState((current) => {
            if (next === null) {
                if (!current.rateLimitRetry) return current;
                const { rateLimitRetry: _removed, ...rest } = current;
                return rest;
            }
            return {
                ...current,
                rateLimitRetry: next,
            };
        });
    }

    private safeUpdateAgentState(updater: (current: any) => any): void {
        if (typeof this.session.updateAgentState !== 'function') return;
        Promise.resolve(this.session.updateAgentState(updater)).catch((error) => {
            this.log(`Failed to sync rateLimitRetry agent state: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
}
