/**
 * Same-machine detection for the app.
 *
 * The app registers a random nonce through the machine RPC channel (which is
 * end-to-end encrypted and authenticated), then asks the browser to fetch
 * `http://127.0.0.1:<httpPort>/local-probe?nonce=...`. Only a browser running
 * on this machine can reach the loopback control server, and only the app that
 * registered the nonce knows it, so a hit proves the browser and the daemon
 * share a machine. Nonces are one-shot and short-lived.
 */

import { LocalProbeNonceSchema, LocalProbeRequestSchema, type LocalProbeResponse } from '@slopus/happy-wire';

export const LOCAL_PROBE_TTL_MS = 30_000;
export const LOCAL_PROBE_MAX_NONCES = 32;

export class LocalProbeNonces {
  private readonly nonces = new Map<string, number>();

  constructor(
    private readonly ttlMs = LOCAL_PROBE_TTL_MS,
    private readonly maxNonces = LOCAL_PROBE_MAX_NONCES,
    private readonly now: () => number = Date.now,
  ) {}

  register(nonce: string): void {
    this.prune();
    this.nonces.delete(nonce);
    while (this.nonces.size >= this.maxNonces) {
      // Map keeps insertion order, so the first key is the oldest nonce.
      const oldest = this.nonces.keys().next().value;
      if (oldest === undefined) break;
      this.nonces.delete(oldest);
    }
    this.nonces.set(nonce, this.now() + this.ttlMs);
  }

  /** Returns true once for a registered, unexpired nonce. */
  consume(nonce: unknown): boolean {
    if (!LocalProbeNonceSchema.safeParse(nonce).success) return false;
    const key = nonce as string;
    const expiresAt = this.nonces.get(key);
    if (expiresAt === undefined) return false;
    this.nonces.delete(key);
    return expiresAt > this.now();
  }

  get size(): number {
    this.prune();
    return this.nonces.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [nonce, expiresAt] of this.nonces) {
      if (expiresAt <= now) this.nonces.delete(nonce);
    }
  }
}

/** Machine RPC handler for `local-probe`. */
export function handleLocalProbeRequest(nonces: LocalProbeNonces, raw: unknown): LocalProbeResponse {
  const parsed = LocalProbeRequestSchema.safeParse(raw);
  if (!parsed.success) return { error: 'Invalid local probe request.' };
  nonces.register(parsed.data.nonce);
  return { ok: true };
}
