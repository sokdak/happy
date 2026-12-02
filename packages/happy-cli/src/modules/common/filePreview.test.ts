import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FILE_PREVIEW_CHUNK_BYTES as chunkSize, type FilePreviewResponse } from '@slopus/happy-wire';
import { previewFile } from './filePreview';

describe('file preview', () => {
    let workspace: string;
    let file: string;

    beforeEach(async () => {
        workspace = await mkdtemp(join(tmpdir(), 'happy-file-preview-'));
        file = join(workspace, '보고서.log');
    });
    afterEach(async () => {
        await rm(workspace, { recursive: true, force: true });
    });

    function chunk(response: FilePreviewResponse) {
        if (response.kind !== 'chunk') throw new Error(JSON.stringify(response));
        return { ...response, text: Buffer.from(response.content, 'base64').toString('utf8') };
    }

    it('opens small, empty and binary files without starting a paged preview', async () => {
        await writeFile(file, 'hello');
        expect(await previewFile(file, workspace, { action: 'open', path: file })).toEqual({ kind: 'inline', content: 'aGVsbG8=' });
        await writeFile(file, '');
        expect(await previewFile(file, workspace, { action: 'open', path: file })).toEqual({ kind: 'inline', content: '' });
        await writeFile(file, Buffer.from([0, 1, 2]));
        expect(await previewFile(file, workspace, { action: 'open', path: file })).toEqual({ kind: 'binary' });
    });

    it('keeps large payloads bounded and does not split UTF-8 characters or CRLF pairs', async () => {
        const text = 'a'.repeat(chunkSize - 1) + '한' + 'b'.repeat(chunkSize - 4) + '\r\n' + 'c'.repeat(chunkSize * 6);
        await writeFile(file, text);
        const first = chunk(await previewFile(file, workspace, { action: 'open', path: file }));
        expect(first.text.endsWith('한')).toBe(true);
        let combined = first.text;
        for (let index = 1; index < first.count; index += 1) {
            const part = chunk(await previewFile(file, workspace, { action: 'chunk', path: file, version: first.version, index }));
            expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(chunkSize + 3);
            combined += part.text;
        }
        expect(combined).toBe(text);
        expect(await previewFile(file, workspace, { action: 'open', path: file, inlineOnly: true })).toMatchObject({ kind: 'error' });
    });

    it('focuses a deep line and rejects stale chunks after a write', async () => {
        await writeFile(file, 'sample log line\r\n'.repeat(100_000) + 'requested line\r\n');
        const opened = chunk(await previewFile(file, workspace, { action: 'open', path: file, line: 100_001 }));
        expect(opened.index).toBeGreaterThan(50);
        expect(opened.text.slice(opened.focusOffset)).toBe('requested line\r\n');
        await appendFile(file, 'another line');
        expect(await previewFile(file, workspace, {
            action: 'chunk', path: file, version: opened.version, index: opened.index - 1,
        })).toMatchObject({ kind: 'error', code: 'changed' });
    });

    it('paginates a small file that would trigger excessive syntax highlighting', async () => {
        await writeFile(file, 'x'.repeat(30_000));
        expect(await previewFile(file, workspace, { action: 'open', path: file })).toMatchObject({ kind: 'chunk', count: 2 });
    });
});
