import { afterEach, describe, expect, it } from 'vitest';
import { LocalProbeNonces, handleLocalProbeRequest } from './localProbe';
import { startDaemonControlServer } from './controlServer';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('LocalProbeNonces', () => {
  it('consumes a valid nonce once and rejects replay or unknown nonces', () => {
    let now = 1000;
    const store = new LocalProbeNonces(30_000, 32, () => now);
    const nonce = 'abcdef0123456789_valid';

    expect(store.consume(nonce)).toBe(false);
    expect(handleLocalProbeRequest(store, { nonce })).toEqual({ ok: true });
    expect(store.consume(nonce)).toBe(true);
    expect(store.consume(nonce)).toBe(false);
  });

  it('expires nonces after TTL and evicts oldest entries past capacity', () => {
    let now = 1000;
    const store = new LocalProbeNonces(5000, 2, () => now);

    store.register('nonce_one_12345678');
    store.register('nonce_two_12345678');
    store.register('nonce_three_123456');

    expect(store.consume('nonce_one_12345678')).toBe(false);
    expect(store.consume('nonce_two_12345678')).toBe(true);

    now += 5000;
    expect(store.consume('nonce_three_123456')).toBe(false);
  });

  it('rejects malformed nonces in both RPC handler and consume', () => {
    const store = new LocalProbeNonces();
    expect(handleLocalProbeRequest(store, { nonce: 'short' })).toMatchObject({ error: expect.any(String) });
    expect(handleLocalProbeRequest(store, { nonce: 'bad nonce with spaces!!' })).toMatchObject({ error: expect.any(String) });
    expect(handleLocalProbeRequest(store, null)).toMatchObject({ error: expect.any(String) });
    expect(store.consume('bad!nonce!1234567890')).toBe(false);
  });
});

describe('controlServer /local-probe', () => {
  it('answers CORS + Private Network Access preflight and verifies one-shot nonces without exposing CORS on other routes', async () => {
    const nonces = new LocalProbeNonces();
    const server = await startDaemonControlServer({
      getChildren: () => [],
      stopSession: () => false,
      spawnSession: async () => ({ type: 'error', errorMessage: 'unused' }),
      requestShutdown: () => {},
      onHappySessionWebhook: () => {},
      localProbeNonces: nonces,
    });
    cleanups.push(() => server.stop());

    const origin = 'https://happy.example.test';
    const baseUrl = `http://127.0.0.1:${server.port}`;

    // Preflight answers CORS + Chrome Private/Local Network Access header.
    const preflight = await fetch(`${baseUrl}/local-probe`, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
    expect(preflight.headers.get('access-control-allow-private-network')).toBe('true');
    expect(preflight.headers.get('access-control-allow-methods')).toBe('GET');

    // Unknown nonce returns 404 with NO CORS headers.
    const miss = await fetch(`${baseUrl}/local-probe?nonce=unknown_nonce_12345678`, {
      headers: { Origin: origin },
    });
    expect(miss.status).toBe(404);
    expect(miss.headers.get('access-control-allow-origin')).toBeNull();

    // Valid registered nonce succeeds once with CORS headers, then fails on replay.
    const nonce = 'registered_nonce_1234567890';
    expect(handleLocalProbeRequest(nonces, { nonce })).toEqual({ ok: true });
    const hit = await fetch(`${baseUrl}/local-probe?nonce=${nonce}`, {
      headers: { Origin: origin },
    });
    expect(hit.status).toBe(204);
    expect(hit.headers.get('access-control-allow-origin')).toBe(origin);
    expect(hit.headers.get('cache-control')).toBe('no-store');

    const replay = await fetch(`${baseUrl}/local-probe?nonce=${nonce}`, {
      headers: { Origin: origin },
    });
    expect(replay.status).toBe(404);
    expect(replay.headers.get('access-control-allow-origin')).toBeNull();

    // Other control server routes must never carry CORS headers.
    const listRes = await fetch(`${baseUrl}/list`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('access-control-allow-origin')).toBeNull();
  });
});
