import type { AgentRateLimitRetry, Session } from '@/sync/storageTypes';

/**
 * Returns the active 429 rate-limit retry state when the session is connected.
 * Disconnected sessions do not show a live retry countdown or button because
 * no CLI process is listening to trigger or accept retries.
 */
export function resolveVisibleRateLimitRetry(
    session: Pick<Session, 'presence' | 'agentState'> | null | undefined,
): AgentRateLimitRetry | null {
    if (!session || session.presence !== 'online') {
        return null;
    }
    const retry = session.agentState?.rateLimitRetry;
    if (!retry || !retry.id || !Number.isFinite(retry.retryAt)) {
        return null;
    }
    return retry;
}

/**
 * Formats remaining milliseconds before automatic retry into a compact
 * human-readable countdown (`2h 02m`, `4m 18s`, `12s`, or `null` once due).
 */
export function formatRateLimitCountdown(remainingMs: number): string | null {
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
        return null;
    }
    const totalSeconds = Math.ceil(remainingMs / 1_000);
    if (totalSeconds < 60) {
        return `${totalSeconds}s`;
    }
    const totalMinutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (totalMinutes < 60) {
        return `${totalMinutes}m ${String(seconds).padStart(2, '0')}s`;
    }
    const totalHours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (totalHours < 24) {
        return minutes > 0
            ? `${totalHours}h ${String(minutes).padStart(2, '0')}m`
            : `${totalHours}h`;
    }
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

/**
 * Formats the scheduled retry epoch timestamp as a local wall-clock string
 * (adding month/day when the reset falls on a different calendar date).
 */
export function formatRateLimitTargetTime(retryAt: number, now: number = Date.now()): string {
    try {
        const target = new Date(retryAt);
        const current = new Date(now);
        const sameDay =
            target.getFullYear() === current.getFullYear()
            && target.getMonth() === current.getMonth()
            && target.getDate() === current.getDate();
        if (sameDay) {
            return target.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        }
        return target.toLocaleString([], {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
        });
    } catch {
        return '';
    }
}
