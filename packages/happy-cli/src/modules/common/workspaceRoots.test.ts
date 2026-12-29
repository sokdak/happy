import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import type { BrowserContext } from 'playwright-core';
import { handleWorkspaceFilePreview } from './filePreview';
import { discoverGitWorkspace, resolveWorkspaceFile, translatePosixPathOnWindows } from './workspaceRoots';
import { prepareWorkspaceHtml } from '@/daemon/browser/workspaceHtml';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createRepoWithWorktrees() {
    const base = await mkdtemp(join(tmpdir(), 'happy-wt-workspace-'));
    cleanups.push(() => rm(base, { recursive: true, force: true }));

    const repo = join(base, 'repo');
    await mkdir(repo, { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    await writeFile(join(repo, 'index.html'), '<h1>main</h1>');
    execFileSync('git', ['add', 'index.html'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const nestedWorktree = join(repo, '.dev', 'worktree', 'feature-a');
    await mkdir(join(repo, '.dev', 'worktree'), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-b', 'feature-a', nestedWorktree], { cwd: repo, stdio: 'ignore' });

    const siblingWorktree = join(base, 'sibling-wt');
    execFileSync('git', ['worktree', 'add', '-b', 'feature-b', siblingWorktree], { cwd: repo, stdio: 'ignore' });

    const outsideDir = join(base, 'outside');
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, 'secret.html'), '<h1>secret</h1>');

    return { base, repo, nestedWorktree, siblingWorktree, outsideDir };
}

describe('workspaceRoots and worktree file preview', () => {
    it('discovers main repo and linked worktrees from either a worktree or the main repo', async () => {
        const { repo, nestedWorktree, siblingWorktree } = await createRepoWithWorktrees();

        const fromWorktree = await discoverGitWorkspace(nestedWorktree);
        const canonicalRepo = await realpath(repo);
        const canonicalNested = await realpath(nestedWorktree);
        const canonicalSibling = await realpath(siblingWorktree);

        expect(fromWorktree.primaryRoot).toBe(canonicalNested);
        expect(fromWorktree.repoRoot).toBe(canonicalRepo);
        expect(fromWorktree.roots).toContain(canonicalRepo);
        expect(fromWorktree.roots).toContain(canonicalNested);
        expect(fromWorktree.roots).toContain(canonicalSibling);
    });

    it('resolves repo-root-relative duplicated worktree paths and sibling worktree files in file preview', async () => {
        const { repo, nestedWorktree, siblingWorktree, outsideDir } = await createRepoWithWorktrees();

        const nestedHtml = join(nestedWorktree, 'docs', 'report.html');
        await mkdir(join(nestedWorktree, 'docs'), { recursive: true });
        await writeFile(nestedHtml, '<h1>nested report</h1>');

        const siblingHtml = join(siblingWorktree, 'docs', 'sibling.html');
        await mkdir(join(siblingWorktree, 'docs'), { recursive: true });
        await writeFile(siblingHtml, '<h1>sibling report</h1>');

        // 1. Inside a worktree session, repo-relative `.dev/worktree/feature-a/docs/report.html` resolves cleanly.
        const duplicated = await handleWorkspaceFilePreview(nestedWorktree, {
            action: 'open',
            path: '.dev/worktree/feature-a/docs/report.html',
        });
        expect(duplicated).toEqual({
            kind: 'inline',
            content: Buffer.from('<h1>nested report</h1>').toString('base64'),
        });

        // 2. Inside the main repo session, a sibling worktree HTML file resolves cleanly.
        const siblingPreview = await handleWorkspaceFilePreview(repo, {
            action: 'open',
            path: siblingHtml,
        });
        expect(siblingPreview).toEqual({
            kind: 'inline',
            content: Buffer.from('<h1>sibling report</h1>').toString('base64'),
        });

        // 3. Outside directory and symlink escapes remain blocked.
        const outsidePreview = await handleWorkspaceFilePreview(nestedWorktree, {
            action: 'open',
            path: join(outsideDir, 'secret.html'),
        });
        expect(outsidePreview).toMatchObject({ kind: 'error', message: expect.stringMatching(/outside/) });

        await symlink(outsideDir, join(nestedWorktree, 'escape-link'), process.platform === 'win32' ? 'junction' : 'dir');
        const escapePreview = await handleWorkspaceFilePreview(nestedWorktree, {
            action: 'open',
            path: './escape-link/secret.html',
        });
        expect(escapePreview).toMatchObject({ kind: 'error', message: expect.stringMatching(/outside/) });
    });

    it('mounts prepareWorkspaceHtml on the worktree root for nested and sibling worktrees', async () => {
        const { repo, nestedWorktree, siblingWorktree, outsideDir } = await createRepoWithWorktrees();

        await mkdir(join(nestedWorktree, 'assets'), { recursive: true });
        await writeFile(join(nestedWorktree, 'assets', 'style.css'), 'body { color: red; }');
        await writeFile(join(nestedWorktree, 'report.html'), '<link rel="stylesheet" href="/assets/style.css">');
        await writeFile(join(siblingWorktree, 'sibling.html'), '<h1>sibling</h1>');

        const fulfillCalls: Array<{ status?: number; path?: string }> = [];
        let handler: ((route: any) => Promise<void>) | undefined;
        const mockContext = {
            routeWebSocket: async () => {},
            route: async (_pattern: string, fn: (route: any) => Promise<void>) => {
                handler = fn;
            },
        } as unknown as BrowserContext;

        // Opening nested worktree HTML from main repo session mounts virtual origin on the worktree root.
        const nestedUrl = await prepareWorkspaceHtml(mockContext, repo, join(nestedWorktree, 'report.html'));
        expect(nestedUrl).toBe('https://happy-preview.invalid/report.html');
        await handler!({
            request: () => ({ url: () => 'https://happy-preview.invalid/assets/style.css', method: () => 'GET' }),
            abort: async () => {},
            fulfill: async (opts: { status?: number; path?: string }) => { fulfillCalls.push(opts); },
        });
        expect(fulfillCalls[0]?.path).toBe(await realpath(join(nestedWorktree, 'assets', 'style.css')));

        // Opening sibling worktree HTML from main repo session works.
        const siblingUrl = await prepareWorkspaceHtml(mockContext, repo, join(siblingWorktree, 'sibling.html'));
        expect(siblingUrl).toBe('https://happy-preview.invalid/sibling.html');

        // Outside HTML is still rejected.
        await expect(prepareWorkspaceHtml(mockContext, repo, join(outsideDir, 'secret.html'))).rejects.toThrow(/outside/);
    });

    it('handles Windows case mismatches and translates MSYS2 POSIX paths on Windows', async () => {
        expect(translatePosixPathOnWindows('/c/Users/Alice/repo/index.html', {
            platform: 'win32',
            homeDir: 'C:\\Users\\Alice',
        })).toBe('C:/Users/Alice/repo/index.html');

        expect(translatePosixPathOnWindows('/home/Alice/desktop/dev/repo/index.html', {
            platform: 'win32',
            homeDir: 'C:\\Users\\Alice',
        })).toBe(win32.join('C:\\Users\\Alice', 'desktop/dev/repo/index.html'));

        expect(translatePosixPathOnWindows('/C:/Users/Alice/index.html', {
            platform: 'win32',
            homeDir: 'C:\\Users\\Alice',
        })).toBe('C:/Users/Alice/index.html');

        // On non-Windows platforms, POSIX paths are untouched.
        expect(translatePosixPathOnWindows('/home/alice/repo/index.html', {
            platform: 'linux',
            homeDir: '/home/alice',
        })).toBe('/home/alice/repo/index.html');

        if (process.platform === 'win32') {
            const { nestedWorktree } = await createRepoWithWorktrees();
            const html = join(nestedWorktree, 'case-check.html');
            await writeFile(html, '<p>ok</p>');
            const flippedCase = html.replace(/^([A-Za-z]):/, (_, d) => `${d.toLowerCase()}:`).replace(/\\happy-wt-workspace-/, '\\HAPPY-WT-WORKSPACE-');
            const resolved = await resolveWorkspaceFile(nestedWorktree, flippedCase);
            expect(resolved.ok).toBe(true);
        }
    });
});
