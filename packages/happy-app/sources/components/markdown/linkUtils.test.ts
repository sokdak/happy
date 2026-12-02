import { describe, expect, it } from 'vitest';
import { isHttpMarkdownLink, isLoopbackMarkdownLink, parseFileMarkdownLink } from './linkUtils';

describe('isHttpMarkdownLink', () => {
    it('accepts http and https links', () => {
        expect(isHttpMarkdownLink('http://example.com')).toBe(true);
        expect(isHttpMarkdownLink('https://example.com/docs')).toBe(true);
        expect(isHttpMarkdownLink(' HTTPS://example.com/docs ')).toBe(true);
    });

    it('rejects non-http schemes and path-like targets', () => {
        expect(isHttpMarkdownLink('mailto:test@example.com')).toBe(false);
        expect(isHttpMarkdownLink('data:text/plain,hello')).toBe(false);
        expect(isHttpMarkdownLink('/Users/me/project/file.ts')).toBe(false);
        expect(isHttpMarkdownLink('packages/happy-app/index.tsx')).toBe(false);
    });
});

describe('session browser links', () => {
    it('opens loopback hosts on the PC using the parsed URL hostname', () => {
        for (const url of ['http://localhost:5173/x', 'https://app.localhost.', 'http://127.0.1.2', 'http://[::1]:3000']) {
            expect(isLoopbackMarkdownLink(url)).toBe(true);
        }
        for (const url of ['https://example.com', 'https://localhost@docs.example', 'http://127.0.0.1.example', 'file:///tmp/report.html']) {
            expect(isLoopbackMarkdownLink(url)).toBe(false);
        }
    });

    it('resolves report and source links against the session directory', () => {
        expect(parseFileMarkdownLink('out/보고서.html', 'C:/work')?.absolutePath).toBe('C:/work/out/보고서.html');
        expect(parseFileMarkdownLink('src/app.ts:42', '/work')).toMatchObject({ absolutePath: '/work/src/app.ts', line: 42 });
        expect(parseFileMarkdownLink('//remote/share/file.html', '/work')).toBeNull();
    });
});
