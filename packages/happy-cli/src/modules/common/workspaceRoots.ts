import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { isPathWithin, normalizeWindowsDrivePrefix } from './pathSecurity';

export interface GitWorkspaceRoots {
    primaryRoot: string;
    repoRoot: string | null;
    roots: string[];
    lexicalRoots: string[];
}

export type ResolvedWorkspaceFile =
    | { ok: true; canonicalFile: string; matchedRoot: string }
    | { ok: false; error: string };

/**
 * Translates MSYS2 / Git-Bash POSIX paths on Windows (such as `/c/Users/...` or
 * `/home/<currentUser>/...`) into native Windows paths so Node's fs APIs can
 * follow git worktree pointers and tool outputs emitted by MSYS2 git.
 */
export function translatePosixPathOnWindows(
    value: string,
    options?: { platform?: NodeJS.Platform; homeDir?: string },
): string {
    const platform = options?.platform ?? process.platform;
    if (platform !== 'win32') return value;

    const stripped = normalizeWindowsDrivePrefix(value, platform);
    if (/^[A-Za-z]:[\\/]/.test(stripped)) {
        return stripped;
    }

    const driveMatch = stripped.match(/^\/([A-Za-z])(\/.*)?$/);
    if (driveMatch) {
        return `${driveMatch[1].toUpperCase()}:${driveMatch[2] || '/'}`;
    }

    const home = options?.homeDir ?? homedir();
    const homeUser = win32.basename(home);
    const homeMatch = stripped.match(/^\/home\/([^/]+)(\/.*)?$/);
    if (homeMatch && homeUser && homeMatch[1].toLowerCase() === homeUser.toLowerCase()) {
        const rest = homeMatch[2] ? homeMatch[2].replace(/^\/+/, '') : '';
        return rest ? win32.join(home, rest) : home;
    }

    return stripped;
}

function normalizeRootKey(root: string): string {
    return process.platform === 'win32' ? root.toLowerCase() : root;
}

async function resolveGitCommonDir(startDir: string): Promise<string | null> {
    let current = startDir;
    while (true) {
        const dotGit = join(current, '.git');
        try {
            const info = await stat(dotGit);
            if (info.isDirectory()) {
                return await realpath(dotGit);
            }
            if (info.isFile()) {
                const raw = await readFile(dotGit, 'utf8');
                const match = raw.match(/^\s*gitdir:\s*(.+?)\s*$/m);
                if (!match) return null;
                const rawGitDir = translatePosixPathOnWindows(match[1].trim());
                const gitDir = resolve(current, rawGitDir);
                let commonDir = gitDir;
                try {
                    const commonRaw = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim();
                    if (commonRaw) {
                        commonDir = resolve(gitDir, translatePosixPathOnWindows(commonRaw));
                    }
                } catch {
                    // No commondir file means gitDir itself is the common dir.
                }
                return await realpath(commonDir);
            }
        } catch {
            // Keep walking up until we find .git or hit the filesystem root.
        }
        const parent = dirname(current);
        if (parent === current) return null;
        current = parent;
    }
}

function buildAliasedRoots(unresolvedDir: string, primaryRoot: string, roots: readonly string[]): string[] {
    const uParts = unresolvedDir.split(sep);
    const cParts = primaryRoot.split(sep);
    while (uParts.length > 1 && cParts.length > 1) {
        const uLast = uParts[uParts.length - 1];
        const cLast = cParts[cParts.length - 1];
        const equal = process.platform === 'win32'
            ? uLast.toLowerCase() === cLast.toLowerCase()
            : uLast === cLast;
        if (!equal) break;
        uParts.pop();
        cParts.pop();
    }
    const uPrefix = uParts.join(sep) || sep;
    const cPrefix = cParts.join(sep) || sep;
    if (normalizeRootKey(uPrefix) === normalizeRootKey(cPrefix)) return [];
    const aliased: string[] = [];
    for (const root of roots) {
        if (isPathWithin(cPrefix, root)) {
            aliased.push(resolve(uPrefix, relative(cPrefix, root)));
        }
    }
    return aliased;
}

/**
 * Discovers the canonical workspace root and any linked git worktrees (plus the
 * main repository checkout) that belong to the same git repository as `directory`.
 */
export async function discoverGitWorkspace(directory: string): Promise<GitWorkspaceRoots> {
    const unresolvedDir = resolve(normalizeWindowsDrivePrefix(directory));
    const primaryRoot = await realpath(unresolvedDir);
    const seen = new Set<string>([normalizeRootKey(primaryRoot)]);
    const roots: string[] = [primaryRoot];
    const lexicalSet = new Set<string>([normalizeRootKey(unresolvedDir), normalizeRootKey(primaryRoot)]);
    const lexicalRoots: string[] = [unresolvedDir, primaryRoot];
    let repoRoot: string | null = null;

    const addLexicalRoot = (candidate: string) => {
        const resolved = resolve(candidate);
        const key = normalizeRootKey(resolved);
        if (!lexicalSet.has(key)) {
            lexicalSet.add(key);
            lexicalRoots.push(resolved);
        }
    };

    const addRoot = async (candidate: string): Promise<string | null> => {
        try {
            const canonical = await realpath(candidate);
            addLexicalRoot(candidate);
            addLexicalRoot(canonical);
            const key = normalizeRootKey(canonical);
            if (!seen.has(key)) {
                seen.add(key);
                roots.push(canonical);
            }
            return canonical;
        } catch {
            return null;
        }
    };

    const commonDir = await resolveGitCommonDir(primaryRoot);
    if (commonDir) {
        if (basename(commonDir).toLowerCase() === '.git') {
            repoRoot = await addRoot(dirname(commonDir));
        }
        const worktreesDir = join(commonDir, 'worktrees');
        try {
            const entries = await readdir(worktreesDir, { withFileTypes: true });
            await Promise.all(entries.map(async (entry) => {
                if (!entry.isDirectory()) return;
                try {
                    const gitdirFile = join(worktreesDir, entry.name, 'gitdir');
                    const raw = (await readFile(gitdirFile, 'utf8')).trim();
                    if (!raw) return;
                    const translated = translatePosixPathOnWindows(raw);
                    const worktreeDotGit = resolve(join(worktreesDir, entry.name), translated);
                    await addRoot(dirname(worktreeDotGit));
                } catch {
                    // Ignore prunable or unreadable worktree metadata.
                }
            }));
        } catch {
            // Repository has no linked worktrees directory.
        }
    }

    for (const aliased of buildAliasedRoots(unresolvedDir, primaryRoot, roots)) {
        addLexicalRoot(aliased);
    }

    return { primaryRoot, repoRoot, roots, lexicalRoots };
}

function isWithinAnyRoot(roots: readonly string[], candidate: string): string | null {
    // Prefer the deepest (most specific) matching root so files inside a nested
    // worktree like `<repo>/.dev/worktree/<name>` bind to that worktree root.
    let best: string | null = null;
    for (const root of roots) {
        if (isPathWithin(root, candidate) && (best === null || root.length > best.length)) {
            best = root;
        }
    }
    return best;
}

/**
 * Resolves a requested file path within a session's workspace or any verified
 * linked git worktree of the same repository, rejecting traversal and symlinks
 * that escape those roots.
 */
export async function resolveWorkspaceFile(
    directory: string,
    rawTarget: string,
): Promise<ResolvedWorkspaceFile> {
    if (!rawTarget || /[\x00-\x1f]/.test(rawTarget)) {
        return { ok: false, error: 'Invalid file path' };
    }
    const normalizedDirectory = normalizeWindowsDrivePrefix(directory);
    const directoryIsUnc = /^[\\/]{2}/.test(normalizedDirectory);
    if (!directoryIsUnc && /^[\\/]{2}/.test(rawTarget)) {
        return { ok: false, error: 'Invalid file path' };
    }

    const { primaryRoot, repoRoot, roots, lexicalRoots } = await discoverGitWorkspace(normalizedDirectory);
    const allowedLexicalRoots = lexicalRoots;

    const normalizedTarget = normalizeWindowsDrivePrefix(rawTarget);
    const translatedTarget = translatePosixPathOnWindows(normalizedTarget);

    // Build candidate paths in priority order without touching the filesystem outside allowed roots.
    const candidates: string[] = [];
    const pushCandidate = (candidate: string) => {
        if (!candidates.includes(candidate)) candidates.push(candidate);
    };

    const targetIsAbsolute = isAbsolute(normalizedTarget);
    pushCandidate(resolve(normalizedDirectory, normalizedTarget));
    if (translatedTarget !== normalizedTarget) {
        pushCandidate(resolve(normalizedDirectory, translatedTarget));
    }

    // When a session runs inside a worktree (e.g. `<repo>/.dev/worktree/<name>`),
    // agents sometimes emit paths relative to the main repository root (such as
    // `.dev/worktree/<name>/report.html` or `docs/report.html`). If the path
    // doesn't exist under the worktree directory itself, fall back to resolving
    // it against the repository root.
    if (!targetIsAbsolute && repoRoot && normalizeRootKey(repoRoot) !== normalizeRootKey(primaryRoot)) {
        pushCandidate(resolve(repoRoot, normalizedTarget));
    }

    let sawAllowedCandidate = false;
    let lastFsError: unknown = null;

    for (const candidate of candidates) {
        if (!isWithinAnyRoot(allowedLexicalRoots, candidate)) {
            continue;
        }
        sawAllowedCandidate = true;
        try {
            const canonicalFile = await realpath(candidate);
            const matchedRoot = isWithinAnyRoot(roots, canonicalFile);
            if (!matchedRoot) {
                return { ok: false, error: 'File is outside this session' };
            }
            return { ok: true, canonicalFile, matchedRoot };
        } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code;
            if (code === 'ENOENT' || code === 'ENOTDIR') {
                lastFsError = error;
                continue;
            }
            throw error;
        }
    }

    if (!sawAllowedCandidate) {
        return { ok: false, error: 'File is outside this session' };
    }

    if (lastFsError instanceof Error) {
        throw lastFsError;
    }
    return { ok: false, error: 'File not found' };
}
