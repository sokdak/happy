/** Relative path prefix where Happy creates git worktrees inside a repo. */
export const WORKTREE_DIR = '.dev/worktree';

/** Absolute path marker used to detect Happy-created worktree paths. */
export const WORKTREE_PATH_MARKER = `/${WORKTREE_DIR}/`;

const HAPPY_WORKTREE_MARKER_REGEX = /[\\/]\.dev[\\/]worktree(?:[\\/]|$)/;
const ANY_WORKTREE_MARKER_REGEX = /[\\/](?:\.dev[\\/]worktree|\.claude[\\/]worktrees|\.worktrees)(?:[\\/]|$)/;

function findHappyWorktreeMatch(path: string): RegExpExecArray | null {
    return HAPPY_WORKTREE_MARKER_REGEX.exec(path);
}

/** Check if a path is inside a Happy-created worktree (supports both `/` and `\`). */
export function isWorktreePath(path: string): boolean {
    const match = findHappyWorktreeMatch(path);
    if (!match) return false;
    // Require a non-empty worktree segment after `.dev/worktree/`.
    const remainder = path.slice(match.index + match[0].length);
    return match[0].endsWith('/') || match[0].endsWith('\\') ? remainder.length > 0 : false;
}

/** Extract the main repository checkout path from a possibly-worktree path. */
export function getRepoPath(path: string): string {
    const match = findHappyWorktreeMatch(path);
    if (!match || (!match[0].endsWith('/') && !match[0].endsWith('\\'))) return path;
    const remainder = path.slice(match.index + match[0].length);
    if (!remainder) return path;
    return path.slice(0, match.index);
}

/** Extract the worktree name from a worktree path, or null if it is not one. */
export function getWorktreeName(path: string): string | null {
    const match = findHappyWorktreeMatch(path);
    if (!match || (!match[0].endsWith('/') && !match[0].endsWith('\\'))) return null;
    const remainder = path.slice(match.index + match[0].length).replace(/[\\/]+$/, '');
    if (!remainder) return null;
    return remainder;
}

/**
 * Check if a path is inside any well-known git worktree directory
 * (`.dev/worktree/<name>`, `.claude/worktrees/<name>`, or `.worktrees/<name>`).
 */
export function isAnyWorktreePath(path: string): boolean {
    const match = ANY_WORKTREE_MARKER_REGEX.exec(path);
    if (!match || (!match[0].endsWith('/') && !match[0].endsWith('\\'))) return false;
    return path.slice(match.index + match[0].length).length > 0;
}

/**
 * Strip a trailing worktree checkout path back to its parent directory.
 * Returns the original path unchanged if it is not a worktree path.
 */
export function getDirectoryRootFromWorktree(path: string): string {
    const match = ANY_WORKTREE_MARKER_REGEX.exec(path);
    if (!match || (!match[0].endsWith('/') && !match[0].endsWith('\\'))) return path;
    const remainder = path.slice(match.index + match[0].length);
    if (!remainder || match.index === 0) return path;
    return path.slice(0, match.index);
}

/**
 * Canonical comparison key for deduplicating and matching filesystem paths
 * across `/` vs `\` separators, trailing slashes, and Windows drive/path case.
 */
export function normalizePathComparisonKey(path: string): string {
    const trimmed = path.trim();
    if (!trimmed) return '';
    let normalized = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/');
    if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
        normalized = normalized.replace(/\/+$/, '');
    }
    if (/^[A-Za-z]:(?:\/|$)/.test(normalized)) {
        return normalized.toLowerCase();
    }
    return normalized;
}

/**
 * Format a worktree path relative to its parent repository directory when nested inside it
 * (e.g. `.dev/worktree/calm-bridge`), or null when the worktree lives outside `repoPath`.
 */
export function formatWorktreeRelativePath(worktreePath: string, repoPath?: string | null): string | null {
    if (!repoPath) return null;
    const normalizedWt = worktreePath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    const normalizedRepo = repoPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!normalizedWt || !normalizedRepo) return null;

    const wtKey = normalizePathComparisonKey(normalizedWt);
    const repoKey = normalizePathComparisonKey(normalizedRepo);
    if (wtKey === repoKey || !wtKey.startsWith(`${repoKey}/`)) {
        return null;
    }
    return normalizedWt.slice(normalizedRepo.length + 1);
}
