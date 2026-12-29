import { describe, expect, it } from 'vitest';
import {
    formatRateLimitCountdown,
    formatRateLimitTargetTime,
    resolveVisibleRateLimitRetry,
} from './rateLimitRetryBannerModel';

describe('resolveVisibleRateLimitRetry', () => {
    const sampleRetry = {
        id: 'retry-1',
        statusCode: 429,
        status: 'waiting' as const,
        detectedAt: 1_700_000_000_000,
        retryAt: 1_700_003_600_000,
        retryAfterMs: 3_600_000,
        attempt: 1,
        provider: 'agy',
        message: 'Quota exceeded',
        delaySource: 'provider' as const,
    };

    it('returns the retry state when the session is online', () => {
        expect(
            resolveVisibleRateLimitRetry({
                presence: 'online',
                agentState: { rateLimitRetry: sampleRetry },
            }),
        ).toEqual(sampleRetry);
    });

    it('hides the banner when the session is offline or has no active retry', () => {
        expect(
            resolveVisibleRateLimitRetry({
                presence: 1_700_000_000_000,
                agentState: { rateLimitRetry: sampleRetry },
            }),
        ).toBeNull();
        expect(
            resolveVisibleRateLimitRetry({
                presence: 'online',
                agentState: { rateLimitRetry: null },
            }),
        ).toBeNull();
        expect(resolveVisibleRateLimitRetry(null)).toBeNull();
    });
});

describe('formatRateLimitCountdown', () => {
    it('formats seconds, minutes, hours, and days cleanly', () => {
        expect(formatRateLimitCountdown(0)).toBeNull();
        expect(formatRateLimitCountdown(-500)).toBeNull();
        expect(formatRateLimitCountdown(400)).toBe('1s');
        expect(formatRateLimitCountdown(45_000)).toBe('45s');
        expect(formatRateLimitCountdown(258_000)).toBe('4m 18s');
        expect(formatRateLimitCountdown((2 * 3600 + 2 * 60) * 1_000)).toBe('2h 02m');
        expect(formatRateLimitCountdown(2 * 3600 * 1_000)).toBe('2h');
        expect(formatRateLimitCountdown((26 * 3600) * 1_000)).toBe('1d 2h');
        expect(formatRateLimitCountdown((48 * 3600) * 1_000)).toBe('2d');
    });
});

describe('formatRateLimitTargetTime', () => {
    it('formats a non-empty local clock time for same-day and next-day timestamps', () => {
        const now = Date.UTC(2026, 11, 29, 5, 0, 0);
        const sameDay = formatRateLimitTargetTime(now + 600_000, now);
        const nextDay = formatRateLimitTargetTime(now + 36 * 3600_000, now);
        expect(sameDay.length).toBeGreaterThan(0);
        expect(nextDay.length).toBeGreaterThan(0);
        expect(nextDay).not.toBe(sameDay);
    });
});
