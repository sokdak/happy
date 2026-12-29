import { describe, expect, it, vi } from 'vitest';
import {
    formatWorktreeRelativePath,
    getDirectoryRootFromWorktree,
    getRepoPath,
    getWorktreeName,
    isAnyWorktreePath,
    isWorktreePath,
    normalizePathComparisonKey,
} from './worktreePaths';
import { parseGitWorktreeList, removeWorktree } from './worktree';
import { formatPathRelativeToHome } from './sessionUtils';

const { machineBash } = vi.hoisted(() => ({ machineBash: vi.fn() }));
vi.mock('@/sync/ops', () => ({ machineBash }));
vi.mock('@/text', () => ({ t: (key: string) => key }));

describe('worktreePaths', () => {
    it('detects Happy worktrees across POSIX and Windows separators', () => {
        expect(isWorktreePath('/repo/.dev/worktree/calm-bridge')).toBe(true);
        expect(getRepoPath('/repo/.dev/worktree/calm-bridge')).toBe('/repo');
        expect(getWorktreeName('/repo/.dev/worktree/calm-bridge')).toBe('calm-bridge');

        expect(isWorktreePath('C:\\Users\\Administrator\\desktop\\dev\\repo\\.dev\\worktree\\calm-bridge')).toBe(true);
        expect(getRepoPath('C:\\Users\\Administrator\\desktop\\dev\\repo\\.dev\\worktree\\calm-bridge')).toBe(
            'C:\\Users\\Administrator\\desktop\\dev\\repo',
        );
        expect(getWorktreeName('C:\\Users\\Administrator\\desktop\\dev\\repo\\.dev\\worktree\\calm-bridge')).toBe(
            'calm-bridge',
        );

        expect(isWorktreePath('C:\\Users\\Administrator\\desktop\\dev\\repo')).toBe(false);
        expect(isWorktreePath('C:\\Users\\Administrator\\desktop\\dev\\repo\\.dev\\worktree\\')).toBe(false);
    });

    it('detects and strips linked worktree paths for directory filtering', () => {
        expect(isAnyWorktreePath('C:\\dev\\repo\\.dev\\worktree\\clever-canyon')).toBe(true);
        expect(getDirectoryRootFromWorktree('C:\\dev\\repo\\.dev\\worktree\\clever-canyon')).toBe('C:\\dev\\repo');

        expect(isAnyWorktreePath('C:\\dev\\repo\\.claude\\worktrees\\fix-499')).toBe(true);
        expect(getDirectoryRootFromWorktree('C:\\dev\\repo\\.claude\\worktrees\\fix-499')).toBe('C:\\dev\\repo');

        expect(isAnyWorktreePath('/home/user/repo/.worktrees/feature-x')).toBe(true);
        expect(getDirectoryRootFromWorktree('/home/user/repo/.worktrees/feature-x')).toBe('/home/user/repo');

        expect(isAnyWorktreePath('/home/user/repo')).toBe(false);
    });

    it('normalizes comparison keys and formats worktree relative paths cleanly', () => {
        expect(normalizePathComparisonKey('C:\\Users\\Admin\\Desktop\\repo\\')).toBe(
            normalizePathComparisonKey('c:/users/admin/desktop/repo'),
        );
        expect(formatWorktreeRelativePath(
            'C:/Users/Administrator/Desktop/dev/repo/.dev/worktree/calm-bridge',
            'C:\\Users\\Administrator\\desktop\\dev\\repo',
        )).toBe('.dev/worktree/calm-bridge');
        expect(formatWorktreeRelativePath('/other/wt', '/repo')).toBeNull();
    });

    it('formats Windows home-relative paths without broken ~/\\ prefixes', () => {
        expect(formatPathRelativeToHome(
            'C:\\Users\\Administrator\\desktop\\dev\\codex-oauth-pool',
            'C:\\Users\\Administrator',
        )).toBe('~/desktop/dev/codex-oauth-pool');
        expect(formatPathRelativeToHome('C:\\Users\\Administrator', 'C:\\Users\\Administrator')).toBe('~');
        expect(formatPathRelativeToHome(
            'C:\\Users\\Administrator2\\dev',
            'C:\\Users\\Administrator',
        )).toBe('C:\\Users\\Administrator2\\dev');
    });
});

describe('parseGitWorktreeList and removeWorktree', () => {
    it('parses CRLF porcelain output, skips prunable/bare entries, and translates MSYS2 paths on Windows', () => {
        const stdout = [
            'worktree /home/Administrator/desktop/dev/codex-oauth-pool',
            'HEAD 1111111',
            'branch refs/heads/main',
            '',
            'worktree /home/Administrator/Desktop/dev/codex-oauth-pool/.dev/worktree/calm-bridge',
            'HEAD 2222222',
            'branch refs/heads/feat/calm-bridge',
            '',
            'worktree C:/Users/Administrator/Desktop/dev/codex-oauth-pool/.dev/worktree/opus-release',
            'HEAD 3333333',
            'detached',
            '',
            'worktree C:/Users/Administrator/Desktop/dev/codex-oauth-pool/.dev/worktree/deleted-wt',
            'HEAD 4444444',
            'branch refs/heads/old',
            'prunable gitdir file points to non-existent location',
            '',
        ].join('\r\n');

        const parsed = parseGitWorktreeList(stdout, 'C:\\Users\\Administrator\\desktop\\dev\\codex-oauth-pool');
        expect(parsed).toEqual([
            {
                path: 'C:\\Users\\Administrator\\Desktop\\dev\\codex-oauth-pool\\.dev\\worktree\\calm-bridge',
                branch: 'feat/calm-bridge',
            },
            {
                path: 'C:\\Users\\Administrator\\Desktop\\dev\\codex-oauth-pool\\.dev\\worktree\\opus-release',
                branch: 'opus-release',
            },
        ]);
    });

    it('removes worktrees using Windows backslash paths', async () => {
        machineBash.mockResolvedValueOnce({ success: true, stdout: '', stderr: '', exitCode: 0 });
        const result = await removeWorktree(
            'machine-1',
            'C:\\Users\\Administrator\\desktop\\dev\\repo\\.dev\\worktree\\calm-bridge',
        );
        expect(result).toEqual({ success: true, error: undefined });
        expect(machineBash).toHaveBeenCalledWith(
            'machine-1',
            'git worktree remove C:\\Users\\Administrator\\desktop\\dev\\repo\\.dev\\worktree\\calm-bridge --force',
            'C:\\Users\\Administrator\\desktop\\dev\\repo',
        );
    });
});
