/**
 * Git worktree operations: create, list, remove
 */

import { machineBash } from '@/sync/ops';
import {
    WORKTREE_DIR,
    WORKTREE_PATH_MARKER,
    getRepoPath,
    getWorktreeName,
    isWorktreePath,
} from './worktreePaths';

export {
    WORKTREE_DIR,
    WORKTREE_PATH_MARKER,
    formatWorktreeRelativePath,
    getDirectoryRootFromWorktree,
    getRepoPath,
    getWorktreeName,
    isAnyWorktreePath,
    isWorktreePath,
    normalizePathComparisonKey,
} from './worktreePaths';

// --- Name generation ---

const adjectives = [
    'clever', 'happy', 'swift', 'bright', 'calm',
    'bold', 'quiet', 'brave', 'wise', 'eager',
    'gentle', 'quick', 'sharp', 'smooth', 'fresh'
];

const nouns = [
    'ocean', 'forest', 'cloud', 'star', 'river',
    'mountain', 'valley', 'bridge', 'beacon', 'harbor',
    'garden', 'meadow', 'canyon', 'island', 'desert'
];

function generateWorktreeName(): string {
    const adjective = adjectives[Math.floor(Math.random() * adjectives.length)];
    const noun = nouns[Math.floor(Math.random() * nouns.length)];
    return `${adjective}-${noun}`;
}

function joinPathPreservingStyle(basePath: string, relativePath: string): string {
    const trimmedBase = basePath.replace(/[\\/]+$/, '');
    const useBackslash = trimmedBase.lastIndexOf('\\') > trimmedBase.lastIndexOf('/');
    const sep = useBackslash ? '\\' : '/';
    const normalizedRel = relativePath.replace(/[\\/]+/g, sep).replace(/^[\\/]+/, '');
    return `${trimmedBase}${sep}${normalizedRel}`;
}

function extractFallbackWorktreeLabel(path: string): string {
    const named = getWorktreeName(path);
    if (named) return named;
    const trimmed = path.replace(/[\\/]+$/, '');
    const parts = trimmed.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || path;
}

/**
 * Translates MSYS2 / Git-Bash POSIX paths emitted by `git worktree list` on
 * Windows (e.g. `/home/Administrator/...` or `/c/Users/...`) back into native
 * Windows paths using the Windows `basePath` and main worktree path as context.
 */
function normalizeGitWorktreePath(
    rawPath: string,
    basePath?: string,
    posixPrefixMap?: { posixPrefix: string; winPrefix: string } | null,
): string {
    const trimmed = rawPath.trim();
    if (!trimmed) return '';
    if (!basePath || !/^[A-Za-z]:[\\/]/.test(basePath)) {
        return trimmed;
    }

    const useBackslash = basePath.lastIndexOf('\\') > basePath.lastIndexOf('/');
    const formatSlashes = (value: string) => (useBackslash ? value.replace(/\//g, '\\') : value.replace(/\\/g, '/'));

    if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
        return formatSlashes(trimmed);
    }

    if (posixPrefixMap) {
        const lowerRaw = trimmed.toLowerCase();
        const lowerPrefix = posixPrefixMap.posixPrefix.toLowerCase();
        if (lowerRaw === lowerPrefix) {
            return formatSlashes(posixPrefixMap.winPrefix);
        }
        if (lowerRaw.startsWith(`${lowerPrefix}/`)) {
            const remainder = trimmed.slice(posixPrefixMap.posixPrefix.length);
            return formatSlashes(`${posixPrefixMap.winPrefix}${remainder}`);
        }
    }

    const driveMatch = trimmed.match(/^\/([A-Za-z])(\/.*)?$/);
    if (driveMatch) {
        return formatSlashes(`${driveMatch[1].toUpperCase()}:${driveMatch[2] || '/'}`);
    }

    const homeMatch = trimmed.match(/^\/home\/([^/]+)(\/.*)?$/i);
    const baseHomeMatch = basePath.match(/^([A-Za-z]:[\\/]Users[\\/][^\\/]+)/i);
    if (homeMatch && baseHomeMatch) {
        const baseUser = baseHomeMatch[1].split(/[\\/]/).pop();
        if (baseUser && baseUser.toLowerCase() === homeMatch[1].toLowerCase()) {
            return formatSlashes(`${baseHomeMatch[1]}${homeMatch[2] || ''}`);
        }
    }

    return trimmed;
}

function inferPosixPrefixMap(
    mainWorktreePath: string,
    basePath?: string,
): { posixPrefix: string; winPrefix: string } | null {
    if (!basePath || !/^[A-Za-z]:[\\/]/.test(basePath) || !mainWorktreePath.startsWith('/')) {
        return null;
    }
    const posixParts = mainWorktreePath.replace(/\/+$/, '').split('/').filter(Boolean);
    const winNormalized = basePath.replace(/\\/g, '/').replace(/\/+$/, '');
    const winParts = winNormalized.split('/').filter(Boolean);

    while (posixParts.length > 0 && winParts.length > 1) {
        const pLast = posixParts[posixParts.length - 1];
        const wLast = winParts[winParts.length - 1];
        if (pLast.toLowerCase() !== wLast.toLowerCase()) break;
        posixParts.pop();
        winParts.pop();
    }

    if (posixParts.length === 0 || winParts.length === 0) return null;
    return {
        posixPrefix: `/${posixParts.join('/')}`,
        winPrefix: winParts.join('/'),
    };
}

// --- Operations ---

export async function createWorktree(
    machineId: string,
    basePath: string
): Promise<{
    success: boolean;
    worktreePath: string;
    branchName: string;
    error?: string;
}> {
    const name = generateWorktreeName();

    // Check if it's a git repository
    const gitCheck = await machineBash(
        machineId,
        'git rev-parse --git-dir',
        basePath
    );

    if (!gitCheck.success) {
        // exitCode -1 means the RPC call itself failed (network, daemon offline, etc.)
        // Don't mask it as "Not a Git repository"
        const isRpcFailure = gitCheck.exitCode === -1;
        return {
            success: false,
            worktreePath: '',
            branchName: '',
            error: isRpcFailure
                ? (gitCheck.stderr || 'Failed to connect to machine')
                : 'Not a Git repository'
        };
    }

    // Create the worktree with new branch
    const worktreePath = `${WORKTREE_DIR}/${name}`;
    let result = await machineBash(
        machineId,
        `git worktree add -b ${name} ${worktreePath}`,
        basePath
    );

    // If worktree exists, try with a different name
    if (!result.success && result.stderr.includes('already exists')) {
        // Try up to 3 times with numbered suffixes
        for (let i = 2; i <= 4; i++) {
            const newName = `${name}-${i}`;
            const newWorktreePath = `${WORKTREE_DIR}/${newName}`;
            result = await machineBash(
                machineId,
                `git worktree add -b ${newName} ${newWorktreePath}`,
                basePath
            );

            if (result.success) {
                return {
                    success: true,
                    worktreePath: joinPathPreservingStyle(basePath, newWorktreePath),
                    branchName: newName,
                    error: undefined
                };
            }
        }
    }

    if (result.success) {
        return {
            success: true,
            worktreePath: joinPathPreservingStyle(basePath, worktreePath),
            branchName: name,
            error: undefined
        };
    }

    return {
        success: false,
        worktreePath: '',
        branchName: '',
        error: result.stderr || 'Failed to create worktree'
    };
}

export interface WorktreeInfo {
    path: string;
    branch: string;
}

export function parseGitWorktreeList(stdout: string, basePath?: string): WorktreeInfo[] {
    const normalizedStdout = stdout.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const blocks = normalizedStdout.split(/\n{2,}/).filter((block) => block.trim().length > 0);
    if (blocks.length <= 1) return [];

    // First block is the main worktree — use it to infer Windows/MSYS2 prefix mapping, then skip it.
    let mainWorktreePath = '';
    for (const line of blocks[0].split('\n')) {
        if (line.startsWith('worktree ')) {
            mainWorktreePath = line.slice('worktree '.length).trim();
            break;
        }
    }
    const posixPrefixMap = mainWorktreePath ? inferPosixPrefixMap(mainWorktreePath, basePath) : null;

    const worktrees: WorktreeInfo[] = [];

    for (const block of blocks.slice(1)) {
        let rawPath = '';
        let branch = '';
        let isBare = false;
        let isPrunable = false;

        for (const line of block.split('\n')) {
            const trimmed = line.trim();
            if (trimmed.startsWith('worktree ')) {
                rawPath = trimmed.slice('worktree '.length).trim();
            } else if (trimmed.startsWith('branch refs/heads/')) {
                branch = trimmed.slice('branch refs/heads/'.length).trim();
            } else if (trimmed === 'bare') {
                isBare = true;
            } else if (trimmed === 'prunable' || trimmed.startsWith('prunable ')) {
                isPrunable = true;
            }
        }

        if (!rawPath || isBare || isPrunable) {
            continue;
        }

        const path = normalizeGitWorktreePath(rawPath, basePath, posixPrefixMap);
        if (path) {
            worktrees.push({ path, branch: branch || extractFallbackWorktreeLabel(path) });
        }
    }

    return worktrees;
}

export async function listWorktrees(
    machineId: string,
    basePath: string
): Promise<WorktreeInfo[]> {
    const result = await machineBash(
        machineId,
        'git worktree list --porcelain',
        basePath
    );
    if (!result.success) return [];

    return parseGitWorktreeList(result.stdout, basePath);
}

export async function removeWorktree(
    machineId: string,
    worktreePath: string
): Promise<{ success: boolean; error?: string }> {
    if (!isWorktreePath(worktreePath)) {
        return { success: false, error: 'Not a worktree path' };
    }
    const basePath = getRepoPath(worktreePath);

    const result = await machineBash(
        machineId,
        `git worktree remove ${worktreePath} --force`,
        basePath
    );
    return {
        success: result.success,
        error: result.success ? undefined : (result.stderr || 'Failed to remove worktree'),
    };
}
