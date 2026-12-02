import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Browser, Page } from 'playwright-core';
import { SessionBrowserRequestSchema, type BrowserFrame, type BrowserInput, type SessionBrowserRequest } from '@slopus/happy-wire';
import { prepareWorkspaceHtml } from './workspaceHtml';

async function launchBrowser() {
    const { chromium } = await import('playwright-core');
    const options = { headless: true, chromiumSandbox: true, timeout: 7000 };
    const candidates = [
        { channel: 'chrome' }, { channel: 'msedge' },
        ...['/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(existsSync).map(executablePath => ({ executablePath })),
    ];
    let installed = false;
    for (const candidate of candidates) {
        try {
            return await chromium.launch({ ...options, ...candidate });
        } catch (error) {
            if (!/not found|doesn.t exist/i.test(String(error))) installed = true;
        }
    }
    throw new Error(installed ? 'Could not start the session browser. Check browser sandbox and OS permissions.' : 'Install Chrome or Microsoft Edge on the session PC.');
}

type Tab = {
    sessionId: string;
    browser?: Browser;
    page?: Page;
    frame: Pick<BrowserFrame, 'seq' | 'jpeg'>;
    notify?: () => void;
    lastSeen: number;
    width: number;
    height: number;
};

async function sendInput(tab: Tab, input: BrowserInput) {
    const page = tab.page!;
    switch (input.type) {
        case 'click':
            return page.mouse.click(input.x * (tab.width - 1), input.y * (tab.height - 1));
        case 'scroll':
            await page.mouse.move(input.x * (tab.width - 1), input.y * (tab.height - 1));
            return page.mouse.wheel(input.dx, input.dy);
        case 'text':
            return page.keyboard.insertText(input.text);
        case 'key':
            return page.keyboard.press(input.key);
    }
}

export class SessionBrowsers {
    private readonly tabs = new Map<string, Tab>();
    private readonly pending = new Set<Promise<unknown>>();
    private sweep?: NodeJS.Timeout;

    constructor(private readonly sessionDirectory: (id: string) => string | undefined) {}

    async handle(raw: unknown) {
        const request = SessionBrowserRequestSchema.parse(raw);
        if (request.action === 'open') {
            const opening = this.open(request);
            this.pending.add(opening);
            try { return await opening; } finally { this.pending.delete(opening); }
        }
        const tab = this.tabs.get(request.tabId);
        if (request.action === 'close' && !tab) return {};
        if (!tab?.page || tab.sessionId !== request.sessionId) throw new Error('Browser tab has closed. Reopen the link.');
        tab.lastSeen = Date.now();
        switch (request.action) {
            case 'close':
                await this.close(request.tabId);
                return {};
            case 'input':
                await sendInput(tab, request.input);
                return {};
            case 'frame':
                if (request.since === tab.frame.seq) {
                    if (tab.notify) throw new Error('A frame request is already pending');
                    await new Promise<void>(resolve => {
                        const done = () => {
                            clearTimeout(timer);
                            tab.notify = undefined;
                            resolve();
                        };
                        const timer = setTimeout(done, 1200);
                        tab.notify = done;
                    });
                }
                const origin = new URL(tab.page.url()).origin;
                return { origin, seq: tab.frame.seq, jpeg: tab.frame.seq === request.since ? undefined : tab.frame.jpeg } satisfies BrowserFrame;
        }
    }

    private async open(request: Extract<SessionBrowserRequest, { action: 'open' }>) {
        const directory = this.sessionDirectory(request.sessionId);
        if (!directory) throw new Error('This daemon has no workspace for the requested session.');
        if (this.tabs.size >= 4) throw new Error('Close a session browser before opening another.');
        const tabId = randomUUID();
        const { width, height } = request;
        const tab: Tab = { sessionId: request.sessionId, width, height, frame: { seq: 0 }, lastSeen: Date.now() };
        this.tabs.set(tabId, tab);
        this.sweep ??= setInterval(() => {
            for (const [id, entry] of this.tabs) {
                if (Date.now() - entry.lastSeen >= 60_000) void this.close(id);
            }
        }, 10_000).unref();
        try {
            const browser = await launchBrowser();
            if (!this.tabs.has(tabId)) {
                await browser.close();
                throw new Error('Browser connection closed');
            }
            tab.browser = browser;
            browser.once('disconnected', () => { void this.close(tabId); });
            const context = await browser.newContext({
                viewport: { width, height },
                acceptDownloads: false,
                serviceWorkers: request.target.kind === 'html' ? 'block' : 'allow',
            });
            const page = await context.newPage();
            tab.page = page;
            context.on('page', extra => { if (extra !== page) void extra.close().catch(() => {}); });
            const target = request.target.kind === 'html'
                ? await prepareWorkspaceHtml(context, directory, request.target.path)
                : request.target.url;
            await page.goto(target, { waitUntil: 'commit', timeout: 12_000 });
            const cdp = await context.newCDPSession(page);
            cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
                if (data !== tab.frame.jpeg && data.length <= 2_000_000) {
                    tab.frame = { seq: tab.frame.seq + 1, jpeg: data };
                    tab.notify?.();
                }
                void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
            });
            await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 72, maxWidth: width, maxHeight: height });
            return { tabId };
        } catch (error) {
            await this.close(tabId);
            throw error;
        }
    }

    private async close(id: string) {
        const tab = this.tabs.get(id);
        this.tabs.delete(id);
        if (!this.tabs.size) {
            clearInterval(this.sweep);
            this.sweep = undefined;
        }
        tab?.notify?.();
        await tab?.browser?.close().catch(() => {});
    }

    async closeAll() {
        await Promise.allSettled([...Array.from(this.tabs.keys(), id => this.close(id)), ...this.pending]);
    }
}
