import { realpath, stat } from 'node:fs/promises';
import { extname, relative, resolve, sep } from 'node:path';
import type { BrowserContext } from 'playwright-core';
import { isPathWithin } from '@/modules/common/pathSecurity';
import { resolveWorkspaceFile } from '@/modules/common/workspaceRoots';

const origin = 'https://happy-preview.invalid';
const maxResourceBytes = 32 * 1024 * 1024;

// The virtual origin exists only inside this browser context. No file server listens on the PC.
export async function prepareWorkspaceHtml(context: BrowserContext, directory: string, target: string) {
    const resolved = await resolveWorkspaceFile(directory, target);
    if (!resolved.ok) throw new Error(resolved.error);
    const { canonicalFile: file, matchedRoot: root } = resolved;

    async function assertPreviewableFile(candidatePath: string) {
        if (/^[\\/]{2}/.test(candidatePath) || /[\x00-\x1f]/.test(candidatePath)) throw new Error('Invalid file path');
        // Reject an outside / network path before touching the filesystem, then check junctions and symlinks.
        const candidate = resolve(root, candidatePath);
        if (!isPathWithin(root, candidate)) throw new Error('File is outside this session');
        const canonical = await realpath(candidate);
        if (!isPathWithin(root, canonical)) throw new Error('File is outside this session');
        const info = await stat(canonical);
        if (!info.isFile() || info.size > maxResourceBytes) throw new Error('Preview requires a regular file under 32 MiB');
        return canonical;
    }

    const initialInfo = await stat(file);
    if (!initialInfo.isFile() || initialInfo.size > maxResourceBytes) {
        throw new Error('Preview requires a regular file under 32 MiB');
    }
    if (!/^\.html?$/i.test(extname(file))) throw new Error('Select an HTML document');
    await context.routeWebSocket('**/*', socket => socket.close());
    await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
        try {
            const path = await assertPreviewableFile('.' + decodeURIComponent(url.pathname));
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
