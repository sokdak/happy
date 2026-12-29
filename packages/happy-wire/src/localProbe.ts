import { z } from 'zod';

/**
 * One-shot nonce the app registers with a daemon over the machine RPC channel
 * before asking the browser to fetch it back from the daemon's loopback HTTP
 * server. A match proves the browser runs on the same machine as the daemon.
 */
export const LocalProbeNonceSchema = z.string().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const LocalProbeRequestSchema = z.object({
    nonce: LocalProbeNonceSchema,
});
export type LocalProbeRequest = z.infer<typeof LocalProbeRequestSchema>;
export type LocalProbeResponse = { ok: true } | { error: string };
