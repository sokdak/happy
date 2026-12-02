import { realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { BrowserContext } from 'playwright-core';

const origin = 'https://happy-preview.invalid';
const maxResourceBytes = 32 * 1024 * 1024;

function inside(root: string, candidate: string) {
    const path = relative(root, candidate);
    return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

// The virtual origin exists only inside this browser context. No file server listens on the PC.
export async function prepareWorkspaceHtml(context: BrowserContext, directory: string, target: string) {
    const root = await realpath(directory);
    async function resolveFile(path: string) {
        if (/^[\\/]{2}/.test(path) || /[\x00-\x1f]/.test(path)) throw new Error('Invalid file path');
        // Reject an outside / network path before touching the filesystem, then check junctions and symlinks.
        const candidate = resolve(directory, path);
        const base = inside(directory, candidate) ? directory : root;
        if (!inside(base, candidate) || relative(base, candidate).includes(':')) throw new Error('File is outside this session');
        const canonical = await realpath(candidate);
        if (!inside(root, canonical)) throw new Error('File is outside this session');
        const info = await stat(canonical);
        if (!info.isFile() || info.size > maxResourceBytes) throw new Error('Preview requires a regular file under 32 MiB');
        return canonical;
    }

    const file = await resolveFile(target);
    if (!/^\.html?$/i.test(extname(file))) throw new Error('Select an HTML document');
    await context.routeWebSocket('**/*', socket => socket.close());
    await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
        try {
            const path = await resolveFile('.' + decodeURIComponent(url.pathname));
            await route.fulfill({ path, headers: {
                'Cache-Control': 'no-store',
                'Content-Security-Policy': "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; form-action 'self'; base-uri 'self'",
            } });
        } catch {
            await route.fulfill({ status: 404, body: 'File unavailable' });
        }
    });
    const urlPath = relative(root, file).split(sep).map(encodeURIComponent).join('/');
    return origin + '/' + urlPath;
}
