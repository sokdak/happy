import { describe, expect, it } from 'vitest';
import {
    computeFallbackRetryDelayMs,
    detectRateLimitFromAssistantText,
    detectRateLimitFromError,
    parseCompoundDurationMs,
    PROVIDER_RESET_BUFFER_MS,
} from './rateLimitRetry';

describe('parseCompoundDurationMs', () => {
    it('parses single and compound duration strings', () => {
        expect(parseCompoundDurationMs('2h 2m')).toBe((2 * 3600 + 2 * 60) * 1_000);
        expect(parseCompoundDurationMs('3h20m35s')).toBe((3 * 3600 + 20 * 60 + 35) * 1_000);
        expect(parseCompoundDurationMs('57m')).toBe(57 * 60 * 1_000);
        expect(parseCompoundDurationMs('23.4s')).toBe(23_400);
        expect(parseCompoundDurationMs('1d 4h')).toBe((28 * 3600) * 1_000);
        expect(parseCompoundDurationMs('500ms')).toBe(500);
        expect(parseCompoundDurationMs('2 minutes and 15 seconds')).toBe(135_000);
    });

    it('returns null when no duration is present', () => {
        expect(parseCompoundDurationMs('no duration here')).toBeNull();
    });
});

describe('detectRateLimitFromError', () => {
    it('parses AGY shared quota 429 JSON error with exact details.windows[].resetAt', () => {
        const now = Date.parse('2026-12-29T05:09:52.000Z');
        const raw = 'agent executor error: generating and executing: request failed (code 429): ' +
            '{"error":{"code":"agy_subscription_share_exceeded","message":"You have used 29.1% of the shared Gemini weekly quota and running or just finished requests hold the rest of your 33.3% share. It resets at 2026-12-29T07:13Z (in 2h 2m).","details":{"windows":[{"group":"gemini","kind":"weekly","reason":"share","resetAt":"2026-12-29T07:12:58.000Z","usedPercent":29.1,"reservedPercent":4.7,"sharePercent":33.3}]}}}';

        const detected = detectRateLimitFromError(new Error(raw), { now });
        expect(detected).not.toBeNull();
        expect(detected?.statusCode).toBe(429);
        expect(detected?.delaySource).toBe('provider');
        const expectedReset = Date.parse('2026-12-29T07:12:58.000Z');
        expect(detected?.retryAfterMs).toBe(expectedReset - now + PROVIDER_RESET_BUFFER_MS);
        expect(detected?.retryAt).toBe(expectedReset + PROVIDER_RESET_BUFFER_MS);
        expect(detected?.message).toBe(
            'You have used 29.1% of the shared Gemini weekly quota and running or just finished requests hold the rest of your 33.3% share. It resets at 2026-12-29T07:13Z (in 2h 2m).',
        );
    });

    it('falls back when AGY 429 payload omits resetAt', () => {
        const now = Date.parse('2026-12-22T05:23:06.000Z');
        const raw = 'request failed (code 429): {"error":{"code":"agy_subscription_share_exceeded","message":"Google subscription share exhausted","details":{"windows":[{"group":"gemini","kind":"weekly"}]}}}';

        const detected = detectRateLimitFromError(raw, { now });
        expect(detected).not.toBeNull();
        expect(detected?.delaySource).toBe('fallback');
        expect(detected?.retryAt).toBeNull();
        expect(detected?.retryAfterMs).toBeNull();
        expect(detected?.message).toBe('Google subscription share exhausted');
    });

    it('parses Retry-After header seconds and HTTP dates from error objects and Fetch Headers', () => {
        const now = Date.parse('2026-12-29T05:00:00.000Z');

        const headers = new Headers({ 'retry-after': '45' });
        const fromHeaders = detectRateLimitFromError({ status: 429, message: 'Too Many Requests', headers }, { now });
        expect(fromHeaders?.delaySource).toBe('provider');
        expect(fromHeaders?.retryAfterMs).toBe(45_000 + PROVIDER_RESET_BUFFER_MS);

        const httpDate = detectRateLimitFromError(
            {
                statusCode: 429,
                message: 'Rate limited',
                headers: { 'Retry-After': 'Tue, 29 Dec 2026 05:02:00 GMT' },
            },
            { now },
        );
        expect(httpDate?.delaySource).toBe('provider');
        expect(httpDate?.retryAfterMs).toBe(120_000 + PROVIDER_RESET_BUFFER_MS);
    });

    it('parses Codex structured errors and OAuth pool cooldownUntil', () => {
        const now = Date.parse('2026-12-29T05:00:00.000Z');
        const codexError = {
            message: 'The selected Codex profile is rate limited',
            codexErrorInfo: { httpStatusCode: 429 },
            details: { cooldownUntil: '2026-12-29T05:05:00.000Z' },
        };
        const detected = detectRateLimitFromError(codexError, { now });
        expect(detected?.statusCode).toBe(429);
        expect(detected?.delaySource).toBe('provider');
        expect(detected?.retryAfterMs).toBe(300_000 + PROVIDER_RESET_BUFFER_MS);
    });

    it('parses Claude synthetic reset copy and explicit rate_limit_event resetsAtMs', () => {
        const now = Date.parse('2026-07-21T23:52:28.000Z');
        const fromCopy = detectRateLimitFromError(
            "You've hit your limit · resets Jul 23 at 6pm (America/Los_Angeles)",
            { now, statusCode: 429 },
        );
        expect(fromCopy?.delaySource).toBe('provider');
        // Jul 23 2026 18:00 PDT = 2026-07-24T01:00:00Z
        const expected = Date.parse('2026-07-24T01:00:00.000Z');
        expect(fromCopy?.retryAt).toBe(expected + PROVIDER_RESET_BUFFER_MS);

        const explicitReset = now + 90_000;
        const fromEvent = detectRateLimitFromError('Rate limit exceeded', {
            now,
            statusCode: 429,
            resetsAtMs: explicitReset,
        });
        expect(fromEvent?.retryAt).toBe(explicitReset + PROVIDER_RESET_BUFFER_MS);
    });

    it('parses Gemini quota reset duration and OpenAI retry-in phrases', () => {
        const now = Date.parse('2026-12-29T05:00:00.000Z');
        const gemini = detectRateLimitFromError(
            { code: -32603, data: { details: 'RESOURCE_EXHAUSTED: Your quota will reset after 3h20m35s.' } },
            { now },
        );
        expect(gemini?.delaySource).toBe('provider');
        expect(gemini?.retryAfterMs).toBe((3 * 3600 + 20 * 60 + 35) * 1_000 + PROVIDER_RESET_BUFFER_MS);

        const openai = detectRateLimitFromError(
            new Error('429 Rate limit reached for gpt-5. Please try again in 23.4s.'),
            { now },
        );
        expect(openai?.delaySource).toBe('provider');
        expect(openai?.retryAfterMs).toBe(23_400 + PROVIDER_RESET_BUFFER_MS);
    });

    it('ignores non-429 errors and redacts credentials in rate-limit messages', () => {
        expect(detectRateLimitFromError(new Error('401 Unauthorized'))).toBeNull();
        expect(detectRateLimitFromError(new Error('Antigravity ACP model is unavailable'))).toBeNull();
        expect(detectRateLimitFromError(new Error('404 Not Found'))).toBeNull();

        const redacted = detectRateLimitFromError(
            new Error('HTTP 429 Too Many Requests with Bearer secret_token_1234567890 and sk-abc1234567890123'),
        );
        expect(redacted).not.toBeNull();
        expect(redacted?.message).not.toContain('secret_token_1234567890');
        expect(redacted?.message).not.toContain('sk-abc1234567890123');
        expect(redacted?.message).toContain('[redacted]');
    });

    it('provides bounded exponential fallback delays', () => {
        expect(computeFallbackRetryDelayMs(1)).toBe(30_000);
        expect(computeFallbackRetryDelayMs(2)).toBe(60_000);
        expect(computeFallbackRetryDelayMs(3)).toBe(120_000);
        expect(computeFallbackRetryDelayMs(99)).toBe(900_000);
    });
});

describe('detectRateLimitFromAssistantText', () => {
    it('detects real in-band AGY / Claude / gateway 429 error responses', () => {
        const now = Date.parse('2026-12-29T05:09:52.000Z');
        const agyChunk = 'request failed (code 429): {"error":{"code":"agy_subscription_share_exceeded","message":"You have used 29.1% of the shared Gemini weekly quota and running or just finished requests hold the rest of your 33.3% share. It resets at 2026-12-29T07:13Z (in 2h 2m).","details":{"windows":[{"group":"gemini","kind":"weekly","reason":"share","resetAt":"2026-12-29T07:12:58.000Z"}]}}}';
        const detectedAgy = detectRateLimitFromAssistantText(agyChunk, { now });
        expect(detectedAgy?.statusCode).toBe(429);
        expect(detectedAgy?.delaySource).toBe('provider');

        const plainAgyQuota = 'You have used 29.1% of the shared Gemini weekly quota. It resets at 2026-12-29T07:13Z (in 2h 2m).';
        expect(detectRateLimitFromAssistantText(plainAgyQuota, { now })?.statusCode).toBe(429);

        const claudeSynthetic = "You've hit your limit · resets Jul 23 at 6pm (America/Los_Angeles)";
        expect(detectRateLimitFromAssistantText(claudeSynthetic, { now })?.statusCode).toBe(429);

        const prefixedError = 'Error: HTTP 429 Too Many Requests. Retry after 30s.';
        const detectedPrefixed = detectRateLimitFromAssistantText(prefixedError, { now });
        expect(detectedPrefixed?.retryAfterMs).toBe(30_000 + PROVIDER_RESET_BUFFER_MS);
    });

    it('never triggers on normal assistant conversation discussing 429 or containing code blocks', () => {
        expect(
            detectRateLimitFromAssistantText(
                'I added HTTP 429 rate-limit handling. When the upstream returns code 429 with Retry-After: 60, Happy will automatically retry after throttling.',
            ),
        ).toBeNull();

        expect(
            detectRateLimitFromAssistantText(
                'Here is an example error payload:\n```json\n{"error":{"code":"agy_subscription_share_exceeded","message":"quota"}}\n```',
            ),
        ).toBeNull();

        expect(
            detectRateLimitFromAssistantText('Everything looks good and all 429 tests passed.'),
        ).toBeNull();
    });
});
