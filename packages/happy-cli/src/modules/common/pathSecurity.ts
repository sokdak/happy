import { isAbsolute, relative, resolve, sep } from 'path';

export interface PathValidationResult {
    valid: boolean;
    resolvedPath?: string;
    error?: string;
}

/**
 * Strip a leading slash before a Windows drive letter (e.g. "/C:/foo" -> "C:/foo").
 */
export function normalizeWindowsDrivePrefix(value: string, platform: NodeJS.Platform = process.platform): string {
    if (platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(value)) {
        return value.slice(1);
    }
    return value;
}

/**
 * Returns true if `candidate` is equal to or nested inside `root`.
 * Uses `path.relative` so Windows path comparisons are case-insensitive and
 * root directories (e.g. `C:\` or `/`) work without double-separator bugs.
 */
export function isPathWithin(root: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
    const rel = relative(root, candidate);
    if (rel === '') return true;
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return false;
    if (platform === 'win32' && rel.includes(':')) return false;
    return true;
}

/**
 * Validates that a path is within the allowed working directory
 * @param targetPath - The path to validate (can be relative or absolute)
 * @param workingDirectory - The session's working directory (must be absolute)
 * @returns Validation result
 */
export function validatePath(targetPath: string, workingDirectory: string): PathValidationResult {
    const normalizedTarget = normalizeWindowsDrivePrefix(targetPath);
    const normalizedWorkingDir = normalizeWindowsDrivePrefix(workingDirectory);

    // Resolve both paths to absolute paths to handle path traversal attempts
    const resolvedTarget = resolve(normalizedWorkingDir, normalizedTarget);
    const resolvedWorkingDir = resolve(normalizedWorkingDir);

    if (!isPathWithin(resolvedWorkingDir, resolvedTarget)) {
        return {
            valid: false,
            resolvedPath: resolvedTarget,
            error: `Access denied: Path '${targetPath}' is outside the working directory`
        };
    }

    return { valid: true, resolvedPath: resolvedTarget };
}
