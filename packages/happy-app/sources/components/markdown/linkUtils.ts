import { parseSessionFileLink, type SessionFileLink } from '@/utils/sessionFileLinks';

const HTTP_URL_PATTERN = /^https?:\/\//i;

export function isHttpMarkdownLink(url: string): boolean {
    if (!HTTP_URL_PATTERN.test(url.trim())) return false;
    try {
        return Boolean(new URL(url).hostname);
    } catch {
        return false;
    }
}

export function parseFileMarkdownLink(url: string, sessionRoot?: string | null): SessionFileLink | null {
    const trimmed = url.trim();
    if (!trimmed || /^[\\/]{2}|^#|[\0\r\n]/.test(trimmed)) {
        return null;
    }
    return parseSessionFileLink(trimmed, { sessionRoot });
}

export function isLoopbackMarkdownLink(url: string): boolean {
    if (!HTTP_URL_PATTERN.test(url.trim())) return false;
    try {
        const host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
        return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(?:\.\d+){3}$/.test(host);
    } catch {
        return false;
    }
}

export function isFileMarkdownLink(url: string, sessionRoot?: string | null): boolean {
    return parseFileMarkdownLink(url, sessionRoot) !== null;
}
