/**
 * HTTP 429 / rate-limit detection and throttling duration extraction.
 *
 * Supports structured errors and provider messages across AGY (Antigravity),
 * Claude, Codex, Gemini, DeepSeek, generic ACP agents, and OAuth/gateway pools.
 */

export const RATE_LIMIT_CONTINUATION_PROMPT =
    'Continue from where you left off after the rate limit.';

/** Small safety buffer added to provider reset timestamps to avoid clock-skew races. */
export const PROVIDER_RESET_BUFFER_MS = 2_000;
export const MIN_RETRY_DELAY_MS = 1_000;
export const MAX_PROVIDER_RETRY_DELAY_MS = 30 * 24 * 60 * 60 * 1_000;
export const FALLBACK_RETRY_DELAYS_MS = [
    30_000,
    60_000,
    120_000,
    300_000,
    600_000,
    900_000,
] as const;

const MAX_RATE_LIMIT_MESSAGE_CHARS = 320;
const MAX_ASSISTANT_ERROR_TEXT_CHARS = 4_000;

export type RateLimitDetection = {
    statusCode: 429;
    /** Sanitized human-readable reason for UI display. */
    message: string;
    /** Epoch ms when the throttling window expires, if reported by the provider. */
    retryAt: number | null;
    /** Computed wait duration in ms (provider delay or null if fallback should be used). */
    retryAfterMs: number | null;
    /** Whether delay came from provider throttling metadata or needs fallback backoff. */
    delaySource: 'provider' | 'fallback';
};

export type RateLimitDetectOptions = {
    now?: number;
    /** Optional explicit reset timestamp in epoch ms (e.g., from Claude rate_limit_event). */
    resetsAtMs?: number | null;
    /** Optional explicit status code from structured provider metadata. */
    statusCode?: number | null;
    /** Optional explicit error code/type from structured provider metadata. */
    errorCode?: string | null;
    /** Optional current attempt number (1-based) to guard stale past timestamps on repeat failures. */
    attempt?: number;
};

const RATE_LIMIT_ERROR_CODES = new Set([
    'rate_limit',
    'rate_limit_exceeded',
    'ratelimitexceeded',
    'resource_exhausted',
    'agy_subscription_share_exceeded',
    'upstream_rate_limited',
    'usage_limit_exceeded',
    'usagelimitexceeded',
    'usage_limit_reached',
    'too_many_requests',
    'key_rpm_exceeded',
    'key_daily_limit_exceeded',
    'key_pool_share_exceeded',
    'global_concurrency_exceeded',
    'quota_exceeded',
    'throttled',
    'throttling_exception',
    'throttlingexception',
]);

const RATE_LIMIT_TEXT_PATTERNS: RegExp[] = [
    /\(\s*code\s*429\s*\)/i,
    /\b(?:http|status|code|error|api)\s*[:=(]?\s*429\b/i,
    /\b429\s+(?:too\s+many\s+requests|rate[\s_-]*limit|resource[\s_-]*exhausted|throttl)/i,
    /\btoo\s+many\s+requests\b/i,
    /\brate[\s_-]*limit(?:ed|\s+exceeded|\s+reached|\s+error)?\b/i,
    /\bRESOURCE_EXHAUSTED\b/,
    /\bagy_subscription_share_exceeded\b/i,
    /\bupstream_rate_limited\b/i,
    /\busage\s+limit\s+(?:reached|exceeded)\b/i,
    /\byou(?:'ve| have)\s+hit\s+your\s+limit\b/i,
    /\bsubscription\s+share\s+(?:exceeded|exhausted)\b/i,
    /\bquota\s+(?:exceeded|exhausted)\b/i,
    /\byour\s+quota\s+will\s+reset\b/i,
    /\bshared\s+\w+\s+(?:weekly|daily|hourly)\s+quota\b/i,
    /\bthrottl(?:ed|ing)\b/i,
];

const STRICT_ASSISTANT_ERROR_PREFIX_RE =
    /^(?:agent\s+execution\s+terminated\s+due\s+to\s+error|agent\s+executor\s+error|generating\s+and\s+executing|antigravity\s+error|api\s+error|request\s+failed|error|failed\s+to\s+generate|codex\s+error|claude\s+reported\s+an\s+error)\s*[:\-]/i;

const STRICT_ASSISTANT_SYNTHETIC_LIMIT_PATTERNS: RegExp[] = [
    /^You have used \d+(?:\.\d+)?% of the shared .+ quota\b/i,
    /^Google subscription share exhausted\b/i,
    /^You(?:'ve| have) hit your limit\b/i,
    /^Claude AI usage limit reached\|\d+$/i,
    /^(?:HTTP\s+)?429(?:\s+Too\s+Many\s+Requests|\s*[:\-])/i,
    /^(?:Too Many Requests|Rate limit exceeded|RESOURCE_EXHAUSTED|Quota exceeded|Usage limit (?:reached|exceeded)|The selected Codex profile is rate limited)\b/i,
    /^Your quota will reset\b/i,
];

const CREDENTIAL_PATTERNS: RegExp[] = [
    /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
    /\bsk-[A-Za-z0-9_-]{12,}\b/g,
    /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization)\s*[:=]\s*["']?[^\s"',}]+["']?/gi,
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sanitizeRateLimitMessage(raw: string): string {
    let text = raw
        .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    for (const pattern of CREDENTIAL_PATTERNS) {
        text = text.replace(pattern, '[redacted]');
    }
    if (text.length > MAX_RATE_LIMIT_MESSAGE_CHARS) {
        return `${text.slice(0, MAX_RATE_LIMIT_MESSAGE_CHARS - 1)}…`;
    }
    return text;
}

function isRateLimitCode(code: unknown): boolean {
    if (typeof code === 'number') return code === 429;
    if (typeof code !== 'string') return false;
    const normalized = code.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
    return normalized === '429' || RATE_LIMIT_ERROR_CODES.has(normalized);
}

function matchesRateLimitText(text: string): boolean {
    if (!text) return false;
    return RATE_LIMIT_TEXT_PATTERNS.some(pattern => pattern.test(text));
}

/**
 * Extracts all balanced JSON objects embedded in a string (e.g.
 * `request failed (code 429): {"error":{...}}`).
 */
function extractEmbeddedJsonObjects(text: string): Record<string, unknown>[] {
    const results: Record<string, unknown>[] = [];
    let searchFrom = 0;
    while (searchFrom < text.length && results.length < 4) {
        const start = text.indexOf('{', searchFrom);
        if (start === -1) break;
        let depth = 0;
        let inString = false;
        let escaped = false;
        let end = -1;
        for (let i = start; i < text.length; i++) {
            const ch = text[i];
            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (ch === '\\') {
                    escaped = true;
                } else if (ch === '"') {
                    inString = false;
                }
                continue;
            }
            if (ch === '"') {
                inString = true;
            } else if (ch === '{') {
                depth++;
            } else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    end = i;
                    break;
                }
            }
        }
        if (end === -1) break;
        const slice = text.slice(start, end + 1);
        try {
            const parsed: unknown = JSON.parse(slice);
            if (isPlainObject(parsed)) {
                results.push(parsed);
            }
        } catch {
            // Ignore non-JSON brace blocks.
        }
        searchFrom = end + 1;
    }
    return results;
}

type CollectedErrorSignals = {
    saw429: boolean;
    texts: string[];
    preferredMessages: string[];
    explicitResetTimestampsMs: number[];
    explicitDelaysMs: number[];
};

function parseTimestampValue(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        // Distinguish unix seconds vs epoch ms.
        if (value > 1e11) return Math.round(value);
        if (value > 1e9) return Math.round(value * 1_000);
        return null;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return null;
        if (/^\d{10,13}$/.test(trimmed)) {
            const num = Number(trimmed);
            return num > 1e11 ? num : num * 1_000;
        }
        const parsed = Date.parse(trimmed);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

function parseRetryAfterHeaderValue(value: unknown, now: number): { resetAtMs?: number; delayMs?: number } | null {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        return { delayMs: Math.round(value * 1_000) };
    }
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const seconds = Number(trimmed);
        if (Number.isFinite(seconds) && seconds >= 0) {
            return { delayMs: Math.round(seconds * 1_000) };
        }
    }
    const durationMs = parseCompoundDurationMs(trimmed);
    if (durationMs !== null) {
        return { delayMs: durationMs };
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
        return { resetAtMs: parsedDate };
    }
    return null;
}

function collectSignals(value: unknown, now: number, out: CollectedErrorSignals, depth = 0, seen = new Set<unknown>()): void {
    if (depth > 8 || value === null || value === undefined) return;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return;
        out.texts.push(trimmed);
        if (matchesRateLimitText(trimmed)) {
            out.saw429 = true;
        }
        for (const obj of extractEmbeddedJsonObjects(trimmed)) {
            collectSignals(obj, now, out, depth + 1, seen);
        }
        return;
    }
    if (typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);

    if (value instanceof Error) {
        if (value.message) {
            collectSignals(value.message, now, out, depth + 1, seen);
        }
        const errRecord = value as unknown as Record<string, unknown>;
        for (const key of ['code', 'status', 'statusCode', 'httpStatusCode', 'apiErrorStatus', 'api_error_status', 'error', 'data', 'details', 'response', 'headers', 'cause']) {
            if (key in errRecord && errRecord[key] !== undefined) {
                collectProperty(key, errRecord[key], now, out, depth + 1, seen);
            }
        }
        return;
    }

    if (Array.isArray(value)) {
        for (const item of value) {
            collectSignals(item, now, out, depth + 1, seen);
        }
        return;
    }

    // Handle Fetch API Headers objects (whose own enumerable properties are empty).
    if (typeof (value as { entries?: unknown }).entries === 'function' && typeof (value as { get?: unknown }).get === 'function') {
        try {
            for (const [headerName, headerVal] of (value as Headers).entries()) {
                collectProperty(headerName, headerVal, now, out, depth + 1, seen);
            }
        } catch {
            // Fall through if exotic object.
        }
    }

    const record = value as Record<string, unknown>;
    // Prefer nested provider error.message for clean banner copy.
    if (typeof record.message === 'string' && record.message.trim().length > 0 && !record.message.trim().startsWith('{')) {
        if (isRateLimitCode(record.code) || isRateLimitCode(record.type) || record.status === 429 || record.statusCode === 429 || matchesRateLimitText(record.message)) {
            out.preferredMessages.push(record.message.trim());
        }
    }
    for (const [key, propValue] of Object.entries(record)) {
        collectProperty(key, propValue, now, out, depth + 1, seen);
    }
}

function collectProperty(
    key: string,
    propValue: unknown,
    now: number,
    out: CollectedErrorSignals,
    depth: number,
    seen: Set<unknown>,
): void {
    const lower = key.toLowerCase();
    if (
        lower === 'status' ||
        lower === 'statuscode' ||
        lower === 'httpstatuscode' ||
        lower === 'apierrorstatus' ||
        lower === 'api_error_status' ||
        lower === 'code' ||
        lower === 'type' ||
        lower === 'codexerrorinfo'
    ) {
        if (isRateLimitCode(propValue)) {
            out.saw429 = true;
        }
    }

    if (
        lower === 'resetat' ||
        lower === 'resetsat' ||
        lower === 'resets_at' ||
        lower === 'reset_at' ||
        lower === 'cooldownuntil' ||
        lower === 'cooldown_until' ||
        lower === 'retryat' ||
        lower === 'retry_at' ||
        lower === 'endsat' ||
        lower === 'ends_at'
    ) {
        const ts = parseTimestampValue(propValue);
        if (ts !== null) {
            out.explicitResetTimestampsMs.push(ts);
        }
        return;
    }

    if (lower === 'retryafterms' || lower === 'retry_after_ms') {
        if (typeof propValue === 'number' && Number.isFinite(propValue) && propValue >= 0) {
            out.explicitDelaysMs.push(Math.round(propValue));
        }
        return;
    }

    if (
        lower === 'retry-after' ||
        lower === 'retryafter' ||
        lower === 'retry_after' ||
        lower === 'x-ratelimit-reset-requests' ||
        lower === 'x-ratelimit-reset-tokens'
    ) {
        const parsed = parseRetryAfterHeaderValue(propValue, now);
        if (parsed?.resetAtMs !== undefined) out.explicitResetTimestampsMs.push(parsed.resetAtMs);
        if (parsed?.delayMs !== undefined) out.explicitDelaysMs.push(parsed.delayMs);
        return;
    }

    collectSignals(propValue, now, out, depth, seen);
}

/**
 * Parses a compound duration string like `2h 2m`, `3h20m35s`, `57m`,
 * `45 seconds`, `1.5 minutes`, `500ms`, `1d 4h`.
 */
export function parseCompoundDurationMs(raw: string): number | null {
    const tokenRe = /(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?![a-z])/gi;
    let totalMs = 0;
    let matched = false;
    let lastEnd = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(raw)) !== null) {
        // Ensure tokens in a compound duration are separated only by whitespace/commas/and.
        if (matched) {
            const gap = raw.slice(lastEnd, match.index);
            if (!/^[\s,]*(?:and\s+)?$/i.test(gap)) {
                break;
            }
        }
        const amount = Number(match[1]);
        if (!Number.isFinite(amount) || amount < 0) return null;
        const unit = match[2].toLowerCase();
        if (unit.startsWith('ms') || unit.startsWith('millisecond') || unit.startsWith('msec')) {
            totalMs += amount;
        } else if (unit.startsWith('s')) {
            totalMs += amount * 1_000;
        } else if (unit.startsWith('m')) {
            totalMs += amount * 60_000;
        } else if (unit.startsWith('h')) {
            totalMs += amount * 3_600_000;
        } else if (unit.startsWith('d')) {
            totalMs += amount * 86_400_000;
        }
        matched = true;
        lastEnd = match.index + match[0].length;
    }
    return matched ? Math.round(totalMs) : null;
}

const MONTH_INDEX: Record<string, number> = {
    jan: 0, january: 0,
    feb: 1, february: 1,
    mar: 2, march: 2,
    apr: 3, april: 3,
    may: 4,
    jun: 5, june: 5,
    jul: 6, july: 6,
    aug: 7, august: 7,
    sep: 8, sept: 8, september: 8,
    oct: 9, october: 9,
    nov: 10, november: 10,
    dec: 11, december: 11,
};

function getTimeZoneOffsetMs(date: Date, timeZone: string): number | null {
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
        }).formatToParts(date);
        const map: Record<string, number> = {};
        for (const p of parts) {
            if (p.type !== 'literal') {
                map[p.type] = Number(p.value);
            }
        }
        const hour = map.hour === 24 ? 0 : map.hour;
        const asUtc = Date.UTC(map.year, map.month - 1, map.day, hour, map.minute, map.second);
        return asUtc - date.getTime();
    } catch {
        return null;
    }
}

function zonedDateTimeToEpochMs(
    year: number,
    monthIndex: number,
    day: number,
    hour: number,
    minute: number,
    timeZone?: string,
): number | null {
    if (!timeZone) {
        const local = new Date(year, monthIndex, day, hour, minute, 0, 0).getTime();
        return Number.isFinite(local) ? local : null;
    }
    const utcGuess = Date.UTC(year, monthIndex, day, hour, minute, 0, 0);
    const offset1 = getTimeZoneOffsetMs(new Date(utcGuess), timeZone);
    if (offset1 === null) return null;
    const adjusted = utcGuess - offset1;
    // Re-evaluate once around DST boundaries.
    const offset2 = getTimeZoneOffsetMs(new Date(adjusted), timeZone);
    return offset2 === null ? adjusted : utcGuess - offset2;
}

/**
 * Parses human clock reset strings such as:
 * - "resets Jul 23 at 6pm (America/Los_Angeles)"
 * - "resets at 4:15 PM (UTC)"
 * - "resets at 16:13"
 */
function extractHumanResetTimestampMs(text: string, now: number): number | null {
    const nowDate = new Date(now);
    const monthTimeRe =
        /\bresets?\s+(?:on\s+)?([A-Za-z]{3,9})\s+(\d{1,2})(?:,?\s*(\d{4}))?(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i;
    const monthMatch = monthTimeRe.exec(text);
    if (monthMatch) {
        const monthIndex = MONTH_INDEX[monthMatch[1].toLowerCase()];
        if (monthIndex !== undefined) {
            const day = Number(monthMatch[2]);
            let hour = Number(monthMatch[4]);
            const minute = monthMatch[5] ? Number(monthMatch[5]) : 0;
            const meridiem = monthMatch[6]?.toLowerCase();
            const tz = monthMatch[7]?.trim();
            if (meridiem === 'pm' && hour < 12) hour += 12;
            if (meridiem === 'am' && hour === 12) hour = 0;
            if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && day >= 1 && day <= 31) {
                const explicitYear = monthMatch[3] ? Number(monthMatch[3]) : null;
                const baseYear = explicitYear ?? nowDate.getUTCFullYear();
                let candidate = zonedDateTimeToEpochMs(baseYear, monthIndex, day, hour, minute, tz);
                if (candidate !== null && explicitYear === null && candidate < now - 12 * 3_600_000) {
                    candidate = zonedDateTimeToEpochMs(baseYear + 1, monthIndex, day, hour, minute, tz);
                }
                if (candidate !== null) return candidate;
            }
        }
    }

    const timeOnlyRe = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i;
    const timeMatch = timeOnlyRe.exec(text);
    if (timeMatch && (timeMatch[3] || timeMatch[2])) {
        let hour = Number(timeMatch[1]);
        const minute = timeMatch[2] ? Number(timeMatch[2]) : 0;
        const meridiem = timeMatch[3]?.toLowerCase();
        const tz = timeMatch[4]?.trim();
        if (meridiem === 'pm' && hour < 12) hour += 12;
        if (meridiem === 'am' && hour === 12) hour = 0;
        if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
            const year = tz ? nowDate.getUTCFullYear() : nowDate.getFullYear();
            const month = tz ? nowDate.getUTCMonth() : nowDate.getMonth();
            const day = tz ? nowDate.getUTCDate() : nowDate.getDate();
            let candidate = zonedDateTimeToEpochMs(year, month, day, hour, minute, tz);
            if (candidate !== null && candidate <= now) {
                candidate = zonedDateTimeToEpochMs(year, month, day + 1, hour, minute, tz);
            }
            if (candidate !== null) return candidate;
        }
    }

    return null;
}

function extractTimingFromText(text: string, now: number): { resetAtMs?: number; delayMs?: number } | null {
    // 1. Legacy Claude pipe format: "Claude AI usage limit reached|1798528378"
    const claudePipe = /usage limit reached\|(\d{10,13})/i.exec(text);
    if (claudePipe) {
        const ts = parseTimestampValue(claudePipe[1]);
        if (ts !== null) return { resetAtMs: ts };
    }

    // 2. ISO 8601 timestamp (e.g. "It resets at 2026-12-29T07:13Z", "2026-12-29T07:12:58.000Z")
    const isoRe = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2}))\b/g;
    const isoTimestamps: number[] = [];
    let isoMatch: RegExpExecArray | null;
    while ((isoMatch = isoRe.exec(text)) !== null) {
        const ts = Date.parse(isoMatch[1]);
        if (Number.isFinite(ts)) isoTimestamps.push(ts);
    }
    if (isoTimestamps.length > 0) {
        const future = isoTimestamps.filter(ts => ts > now - 5_000);
        if (future.length > 0) {
            return { resetAtMs: Math.max(...future) };
        }
    }

    // 3. Explicit Retry-After header embedded in text
    const retryAfterHeader = /\bretry[-_\s]?after\s*[:=]\s*([^\r\n,;]+)/i.exec(text);
    if (retryAfterHeader) {
        const parsed = parseRetryAfterHeaderValue(retryAfterHeader[1], now);
        if (parsed) return parsed;
    }

    // 4. Relative duration phrases ("in 2h 2m", "after 3h20m35s", "retry in 30s", "wait 15 seconds")
    const unitGroup = '(?:milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?![a-z])';
    const durationSeq = `(?:\\d+(?:\\.\\d+)?\\s*${unitGroup}[\\s,]*)+`;
    const relativePhrases = [
        new RegExp(`\\b(?:resets?|try\\s+again|retry|available|resume)\\s+(?:in|after)\\s+(${durationSeq})`, 'i'),
        new RegExp(`\\(\\s*in\\s+(${durationSeq})\\s*\\)`, 'i'),
        new RegExp(`\\bwait\\s+(${durationSeq})`, 'i'),
        new RegExp(`\\bretry\\s+after\\s+(${durationSeq})`, 'i'),
    ];
    for (const re of relativePhrases) {
        const m = re.exec(text);
        if (m) {
            const ms = parseCompoundDurationMs(m[1]);
            if (ms !== null && ms > 0) {
                return { delayMs: ms };
            }
        }
    }

    // 5. Human clock time ("resets Jul 23 at 6pm (America/Los_Angeles)")
    const humanTs = extractHumanResetTimestampMs(text, now);
    if (humanTs !== null) {
        return { resetAtMs: humanTs };
    }

    return null;
}

function finalizeTiming(
    now: number,
    resetTimestampsMs: number[],
    delaysMs: number[],
    attempt = 1,
): { retryAt: number | null; retryAfterMs: number | null; delaySource: 'provider' | 'fallback' } {
    // Prefer exact reset timestamps over coarse rounded relative delays (e.g.
    // JSON `resetAt: "2026-12-29T07:12:58.000Z"` beats `(in 2h 2m)`).
    const validResetTimestamps = resetTimestampsMs.filter(ts => Number.isFinite(ts) && ts > 0);
    if (validResetTimestamps.length > 0) {
        const future = validResetTimestamps.filter(ts => ts > now);
        if (future.length > 0) {
            const target = Math.max(...future);
            const rawDelay = target - now;
            if (rawDelay <= MAX_PROVIDER_RETRY_DELAY_MS) {
                const delayMs = Math.max(MIN_RETRY_DELAY_MS, rawDelay + PROVIDER_RESET_BUFFER_MS);
                return { retryAt: now + delayMs, retryAfterMs: delayMs, delaySource: 'provider' };
            }
        }
        const barelyPast = validResetTimestamps.filter(ts => ts <= now && now - ts <= 5_000);
        if (barelyPast.length > 0 && attempt <= 1) {
            return {
                retryAt: now + PROVIDER_RESET_BUFFER_MS,
                retryAfterMs: PROVIDER_RESET_BUFFER_MS,
                delaySource: 'provider',
            };
        }
    }

    const validDelays = delaysMs.filter(ms => Number.isFinite(ms) && ms > 0 && ms <= MAX_PROVIDER_RETRY_DELAY_MS);
    if (validDelays.length > 0) {
        const rawDelay = Math.max(...validDelays);
        const delayMs = Math.max(MIN_RETRY_DELAY_MS, rawDelay + PROVIDER_RESET_BUFFER_MS);
        return { retryAt: now + delayMs, retryAfterMs: delayMs, delaySource: 'provider' };
    }

    return { retryAt: null, retryAfterMs: null, delaySource: 'fallback' };
}

function pickDisplayMessage(signals: CollectedErrorSignals): string {
    const preferred = signals.preferredMessages.find(m => m.length > 0);
    if (preferred) {
        return sanitizeRateLimitMessage(preferred);
    }
    const firstText = signals.texts.find(t => t.length > 0);
    if (firstText) {
        return sanitizeRateLimitMessage(firstText);
    }
    return 'HTTP 429 rate limit exceeded';
}

export function computeFallbackRetryDelayMs(attempt: number): number {
    const idx = Math.max(0, Math.min(FALLBACK_RETRY_DELAYS_MS.length - 1, attempt - 1));
    return FALLBACK_RETRY_DELAYS_MS[idx];
}

/**
 * Detects an HTTP 429 / rate-limit failure from an error object, RPC failure,
 * structured provider failure, or error string.
 */
export function detectRateLimitFromError(
    error: unknown,
    options: RateLimitDetectOptions = {},
): RateLimitDetection | null {
    const now = options.now ?? Date.now();
    const signals: CollectedErrorSignals = {
        saw429: options.statusCode === 429 || isRateLimitCode(options.errorCode),
        texts: [],
        preferredMessages: [],
        explicitResetTimestampsMs: [],
        explicitDelaysMs: [],
    };

    if (typeof options.resetsAtMs === 'number' && Number.isFinite(options.resetsAtMs) && options.resetsAtMs > 0) {
        signals.explicitResetTimestampsMs.push(options.resetsAtMs);
    }

    collectSignals(error, now, signals);

    if (!signals.saw429) {
        return null;
    }

    // If no structured timestamp/delay was found in JSON/headers, parse from text.
    if (signals.explicitResetTimestampsMs.length === 0 && signals.explicitDelaysMs.length === 0) {
        for (const text of [...signals.preferredMessages, ...signals.texts]) {
            const parsed = extractTimingFromText(text, now);
            if (parsed?.resetAtMs !== undefined) {
                signals.explicitResetTimestampsMs.push(parsed.resetAtMs);
                break;
            }
            if (parsed?.delayMs !== undefined) {
                signals.explicitDelaysMs.push(parsed.delayMs);
                break;
            }
        }
    }

    const timing = finalizeTiming(now, signals.explicitResetTimestampsMs, signals.explicitDelaysMs, options.attempt ?? 1);
    return {
        statusCode: 429,
        message: pickDisplayMessage(signals),
        ...timing,
    };
}

/**
 * Strict detector for in-band assistant text (used when a backend such as
 * `agy acp` emits an executor 429 error as an assistant message chunk and
 * resolves `end_turn` instead of rejecting the prompt RPC).
 *
 * Deliberately rejects normal prose and code blocks to guarantee zero false
 * positives when an assistant discusses HTTP 429 in conversation.
 */
export function detectRateLimitFromAssistantText(
    text: string,
    options: RateLimitDetectOptions = {},
): RateLimitDetection | null {
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > MAX_ASSISTANT_ERROR_TEXT_CHARS) {
        return null;
    }
    if (trimmed.includes('```')) {
        return null;
    }

    // 1. Check embedded JSON error object with explicit 429 / rate-limit error code.
    const jsonObjects = extractEmbeddedJsonObjects(trimmed);
    const hasStructuredRateLimitJson = jsonObjects.some((obj) => {
        const err = isPlainObject(obj.error) ? obj.error : obj;
        return (
            isRateLimitCode(err.code) ||
            isRateLimitCode(err.status) ||
            isRateLimitCode(err.statusCode) ||
            isRateLimitCode(err.type)
        );
    });

    // 2. Anchored error prefix + 429/rate-limit signal.
    const hasAnchoredErrorPrefix =
        STRICT_ASSISTANT_ERROR_PREFIX_RE.test(trimmed) && matchesRateLimitText(trimmed);

    // 3. Exact anchored provider synthetic rate-limit message.
    const hasSyntheticLimitPattern =
        STRICT_ASSISTANT_SYNTHETIC_LIMIT_PATTERNS.some(pattern => pattern.test(trimmed));

    if (!hasStructuredRateLimitJson && !hasAnchoredErrorPrefix && !hasSyntheticLimitPattern) {
        return null;
    }

    return detectRateLimitFromError(trimmed, { ...options, statusCode: 429 });
}
