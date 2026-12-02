import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserFrame } from '@slopus/happy-wire';
import { SessionBrowsers } from './sessionBrowser';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function manager(root: string) {
    const tabs = new SessionBrowsers(id => id === 'session-a' ? root : undefined);
    cleanups.push(() => tabs.closeAll());
    return tabs;
}

const open = { action: 'open', sessionId: 'session-a', width: 400, height: 600 } as const;
it('requires a session known to this daemon and accepts only browser URL schemes', async () => {
    const tabs = manager(tmpdir());
    await expect(tabs.handle({ ...open, sessionId: 'another-machine', target: { kind: 'url', url: 'http://localhost' } })).rejects.toThrow(/no workspace/);
    await expect(tabs.handle({ ...open, target: { kind: 'url', url: 'file:///example.html' } })).rejects.toThrow();
});

// Runs on a host with a local Chrome/Edge/Chromium installation.
describe.runIf(process.env.HAPPY_TEST_SESSION_BROWSER === '1')('installed browser', () => {
    it('streams a local page, dispatches click, Korean text and scroll, and scopes tabs to the session', async () => {
        const received = new Set<string>();
        const server = createServer((req, res) => {
            const url = new URL(req.url!, 'http://localhost');
            if (url.pathname === '/event') {
                received.add(url.searchParams.get('value')!);
                res.end();
                return;
            }
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end('<body style="margin:0;height:3000px"><input style="width:100%;height:100px" onclick="fetch(\'/event?value=click\')" oninput="fetch(\'/event?value=\'+encodeURIComponent(this.value))"><script>onscroll=()=>fetch("/event?value=scroll")</script></body>');
        });
        await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
        cleanups.push(() => new Promise<void>(done => server.close(() => done())));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Port unavailable');
        const tabs = manager(tmpdir());
        const { tabId } = await tabs.handle({ ...open, target: { kind: 'url', url: 'http://127.0.0.1:' + address.port } }) as { tabId: string };
        const tab = { sessionId: open.sessionId, tabId };
        const first = await tabs.handle({ ...tab, action: 'frame', since: 0 }) as BrowserFrame;
        expect(first.jpeg?.startsWith('/9j/')).toBe(true);
        await expect(tabs.handle({ ...tab, sessionId: 'other', action: 'frame', since: 0 })).rejects.toThrow(/closed/);
        for (const input of [{ type: 'click', x: 0.5, y: 0.05 }, { type: 'text', text: '한글' }, { type: 'scroll', x: 0.5, y: 0.5, dx: 0, dy: 300 }]) {
            await tabs.handle({ ...tab, action: 'input', input });
        }
        await expect.poll(() => [...received].sort()).toEqual(['click', 'scroll', '한글']);
        await tabs.handle({ ...tab, action: 'close' });
        await expect(tabs.handle({ ...tab, action: 'frame', since: 0 })).rejects.toThrow(/closed/);
    }, 30_000);

    it('renders relative CSS and images from a Korean path and rejects a junction outside the workspace', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'happy-browser-test-'));
        cleanups.push(() => rm(dir, { recursive: true, force: true }));
        const root = join(dir, '워크 스페이스');
        await mkdir(root);
        await writeFile(join(root, '보고서.html'), '<link rel="stylesheet" href="./colors.css"><img src="./badge.svg">');
        await writeFile(join(root, 'badge.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="red"/></svg>');
        await writeFile(join(root, 'colors.css'), 'html { background: rgb(10, 120, 220) }');
        await writeFile(join(dir, 'outside.html'), '<h1>outside</h1>');
        await symlink(dir, join(root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
        const tabs = manager(root);
        const { tabId } = await tabs.handle({ ...open, target: { kind: 'html', path: './보고서.html' } }) as { tabId: string };
        const sharp = (await import('sharp')).default;
        let since = 0;
        await expect.poll(async () => {
            const frame = await tabs.handle({ action: 'frame', sessionId: open.sessionId, tabId, since }) as BrowserFrame;
            since = frame.seq;
            if (!frame.jpeg) return false;
            const decoded = sharp(Buffer.from(frame.jpeg, 'base64'));
            const stats = await decoded.stats();
            const pixel = await decoded.extract({ left: 24, top: 24, width: 1, height: 1 }).raw().toBuffer();
            return pixel[0] > 240 && pixel[1] < 15 && Math.abs(stats.channels[1].mean - 120) < 4 && Math.abs(stats.channels[2].mean - 220) < 4;
        }, { timeout: 5000 }).toBe(true);
        const stable = await tabs.handle({ action: 'frame', sessionId: open.sessionId, tabId, since }) as BrowserFrame;
        expect(stable.jpeg).toBeUndefined();
        await expect(tabs.handle({ ...open, target: { kind: 'html', path: './outside/outside.html' } })).rejects.toThrow(/outside this session/);
    }, 30_000);
});
