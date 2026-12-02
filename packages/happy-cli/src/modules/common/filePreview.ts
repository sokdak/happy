import { constants } from 'node:fs';
import { open, realpath, stat, type FileHandle } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import {
    FILE_PREVIEW_CHUNK_BYTES,
    INLINE_FILE_PREVIEW_BYTES,
    FilePreviewRequestSchema,
    type FilePreviewRequest,
    type FilePreviewResponse,
} from '@slopus/happy-wire';
import { validatePath } from './pathSecurity';

const CHUNK = FILE_PREVIEW_CHUNK_BYTES;
const SCAN_BYTES = 256 * 1024;

export async function handleWorkspaceFilePreview(directory: string, raw: unknown): Promise<FilePreviewResponse> {
    const parsed = FilePreviewRequestSchema.safeParse(raw);
    if (!parsed.success) return { kind: 'error', message: 'Invalid file preview request.' };
    const path = validatePath(parsed.data.path, directory);
    if (!path.valid || !path.resolvedPath) {
        return { kind: 'error', message: path.error ?? 'Invalid file path.' };
    }
    try {
        return await previewFile(path.resolvedPath, directory, parsed.data);
    } catch (error) {
        return { kind: 'error', message: error instanceof Error ? error.message : 'Failed to read file.' };
    }
}

async function read(handle: FileHandle, offset: number, length: number) {
    const buffer = Buffer.alloc(length);
    let used = 0;
    while (used < length) {
        const { bytesRead } = await handle.read(buffer, used, length - used, offset + used);
        if (bytesRead === 0) break;
        used += bytesRead;
    }
    return buffer.subarray(0, used);
}

function fitsInline(buffer: Buffer) {
    let lines = 0;
    for (let start = 0; start < buffer.length;) {
        const newline = buffer.indexOf(10, start);
        const end = newline === -1 ? buffer.length : newline;
        if (end - start > 4096 || ++lines > 2000) return false;
        start = end + 1;
    }
    return true;
}

function looksBinary(buffer: Buffer) {
    if (buffer.includes(0)) return true;
    let control = 0;
    for (const byte of buffer) {
        if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) control += 1;
    }
    return control > buffer.length * 0.1;
}

async function seekLine(handle: FileHandle, line: number, size: number) {
    let remaining = line - 1;
    if (remaining <= 0) return 0;
    const deadline = Date.now() + 8000;
    for (let offset = 0; offset < size;) {
        if (Date.now() >= deadline) throw new Error('Could not reach this line. Open the file without a line number and scroll to it.');
        const block = await read(handle, offset, Math.min(SCAN_BYTES, size - offset));
        if (block.length === 0) break;
        for (let newline = block.indexOf(10); newline !== -1; newline = block.indexOf(10, newline + 1)) {
            if (--remaining === 0) return offset + newline + 1;
        }
        offset += block.length;
    }
    return size;
}

// Align every boundary the same way for forward, backward and direct reads.
function boundary(buffer: Buffer, index: number) {
    if (index > 0 && buffer[index - 1] === 13 && buffer[index] === 10) return index + 1;
    const stop = Math.min(buffer.length, index + 3);
    while (index < stop && (buffer[index] & 0xc0) === 0x80) index += 1;
    return index;
}

export async function previewFile(
    resolvedPath: string,
    workingDirectory: string | null,
    request: FilePreviewRequest,
): Promise<FilePreviewResponse> {
    const path = await realpath(resolvedPath);
    if (workingDirectory) {
        const within = relative(await realpath(workingDirectory), path);
        if (within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) {
            return { kind: 'error', message: 'File is outside the session directory.' };
        }
    }
    if (!(await stat(path)).isFile()) return { kind: 'error', message: 'Select a regular file to preview.' };
    const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
        const initial = await handle.stat();
        if (!initial.isFile()) return { kind: 'error', message: 'Select a regular file to preview.' };
        const identity = (info: typeof initial) => [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
        const version = identity(initial);
        const changed = { kind: 'error', code: 'changed', message: 'The file changed. Reload to continue.' } as const;
        if (request.action === 'chunk' && request.version !== version) return changed;

        const result = await readPreview(handle, initial.size, version, request);
        return identity(await handle.stat()) === version ? result : changed;
    } finally {
        await handle.close();
    }
}

async function readPreview(handle: FileHandle, size: number, version: string, request: FilePreviewRequest): Promise<FilePreviewResponse> {
    if (request.action === 'open') {
        const large = { kind: 'error', message: 'This file is too large for an inline preview.' } as const;
        if (request.inlineOnly && size > INLINE_FILE_PREVIEW_BYTES) return large;
        const sample = await read(handle, 0, Math.min(size, size <= INLINE_FILE_PREVIEW_BYTES ? size : CHUNK));
        if (looksBinary(sample)) return { kind: 'binary' };
        if (size <= INLINE_FILE_PREVIEW_BYTES && fitsInline(sample)) {
            return { kind: 'inline', content: sample.toString('base64') };
        }
        if (request.inlineOnly) return large;
    }
    const count = Math.ceil(size / CHUNK);
    const target = request.action === 'open' ? await seekLine(handle, request.line ?? 1, size) : null;
    const index = request.action === 'chunk' ? request.index : Math.min(Math.floor((target ?? 0) / CHUNK), count - 1);
    if (index >= count) return { kind: 'error', message: 'This part of the file is unavailable.' };

    const offset = index * CHUNK;
    const context = offset ? 1 : 0;
    const buffer = await read(handle, offset - context, Math.min(CHUNK + context + 3, size - offset + context));
    const start = context ? boundary(buffer, context) : 0;
    const stop = boundary(buffer, Math.min(CHUNK + context, buffer.length));
    const bytes = buffer.subarray(start, stop);
    const focusOffset = target !== null && request.action === 'open' && request.line
        ? new TextDecoder('utf-8', { ignoreBOM: index !== 0 })
            .decode(buffer.subarray(start, Math.min(stop, Math.max(start, target - offset + context)))).length
        : undefined;
    return { kind: 'chunk', index, count, content: bytes.toString('base64'), version, focusOffset };
}
