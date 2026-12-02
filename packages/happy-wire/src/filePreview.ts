import { z } from 'zod';

export const FILE_PREVIEW_CHUNK_BYTES = 16 * 1024;
export const INLINE_FILE_PREVIEW_BYTES = 64 * 1024;

export const FilePreviewRequestSchema = z.discriminatedUnion('action', [
    z.object({
        action: z.literal('open'),
        path: z.string().min(1).max(8192),
        line: z.number().int().positive().optional(),
        inlineOnly: z.boolean().optional(),
    }),
    z.object({
        action: z.literal('chunk'),
        path: z.string().min(1).max(8192),
        version: z.string().min(1).max(160),
        index: z.number().int().nonnegative().max(Math.floor(Number.MAX_SAFE_INTEGER / FILE_PREVIEW_CHUNK_BYTES)),
    }),
]);

export type FilePreviewRequest = z.infer<typeof FilePreviewRequestSchema>;
export const DaemonFilePreviewRequestSchema = z.object({
    sessionId: z.string().min(1).max(256),
    request: FilePreviewRequestSchema,
});
export type DaemonFilePreviewRequest = z.infer<typeof DaemonFilePreviewRequestSchema>;
export type FilePreviewResponse =
    | { kind: 'inline'; content: string }
    | { kind: 'binary' }
    | { kind: 'chunk'; index: number; count: number; content: string; version: string; focusOffset?: number }
    | { kind: 'error'; message: string; code?: 'changed' | 'session-unavailable' };
