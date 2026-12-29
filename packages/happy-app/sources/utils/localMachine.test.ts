import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Machine } from '@/sync/storageTypes';
import {
    getLocalMachineProbeKey,
    isKnownLocalMachine,
    probeLocalMachine,
    resetLocalMachineProbeCacheForTests,
} from './localMachine';

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@/sync/apiSocket', () => ({ apiSocket: { machineRPC: vi.fn() } }));

function makeMachine(overrides: Partial<Machine> = {}): Machine {
    return {
        id: 'machine-1',
        seq: 1,
        createdAt: 1,
        updatedAt: 1,
        active: true,
        activeAt: Date.now(),
        metadata: null,
        metadataVersion: 1,
        daemonState: {
            status: 'running',
            localProbeVersion: 1,
            httpPort: 58692,
            pid: 4242,
        },
        daemonStateVersion: 1,
        ...overrides,
    };
}

describe('localMachine probe', () => {
    beforeEach(() => {
        resetLocalMachineProbeCacheForTests();
    });

    it('returns null probe key when not on web, offline, missing version, or invalid port', () => {
        const machine = makeMachine();
        expect(getLocalMachineProbeKey(machine, 'ios')).toBeNull();
        expect(getLocalMachineProbeKey(makeMachine({ active: false }), 'web')).toBeNull();
        expect(getLocalMachineProbeKey(makeMachine({ daemonState: { httpPort: 58692 } }), 'web')).toBeNull();
        expect(getLocalMachineProbeKey(makeMachine({ daemonState: { localProbeVersion: 1 } }), 'web')).toBeNull();
        expect(getLocalMachineProbeKey(makeMachine({ daemonState: { localProbeVersion: 1, httpPort: 0 } }), 'web')).toBeNull();
        expect(getLocalMachineProbeKey(machine, 'web')).toBe('machine-1:58692:4242');
    });

    it('registers a nonce via machineRPC, verifies via loopback fetch, and caches positive result', async () => {
        const machine = makeMachine();
        const rpc = vi.fn().mockResolvedValue({ ok: true });
        const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));

        expect(isKnownLocalMachine(machine, { platformOS: 'web' })).toBe(false);
        const result = await probeLocalMachine(machine, { platformOS: 'web', rpc, fetchImpl });

        expect(result).toBe(true);
        expect(isKnownLocalMachine(machine, { platformOS: 'web' })).toBe(true);
        expect(rpc).toHaveBeenCalledTimes(1);
        const [, method, params] = rpc.mock.calls[0];
        expect(method).toBe('local-probe');
        expect(params.nonce).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
        expect(fetchImpl).toHaveBeenCalledWith(
            `http://127.0.0.1:58692/local-probe?nonce=${encodeURIComponent(params.nonce)}`,
            expect.objectContaining({
                method: 'GET',
                mode: 'cors',
                cache: 'no-store',
                credentials: 'omit',
                targetAddressSpace: 'local',
            }),
        );

        // Cached hit skips RPC and fetch.
        expect(await probeLocalMachine(machine, { platformOS: 'web', rpc, fetchImpl })).toBe(true);
        expect(rpc).toHaveBeenCalledTimes(1);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('dedupes concurrent in-flight probes for the same daemon instance', async () => {
        const machine = makeMachine();
        let resolveFetch!: (res: Response) => void;
        const rpc = vi.fn().mockResolvedValue({ ok: true });
        const fetchImpl = vi.fn().mockImplementation(
            () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
        );

        const p1 = probeLocalMachine(machine, { platformOS: 'web', rpc, fetchImpl });
        const p2 = probeLocalMachine(machine, { platformOS: 'web', rpc, fetchImpl });
        await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
        resolveFetch(new Response(null, { status: 204 }));

        expect(await Promise.all([p1, p2])).toEqual([true, true]);
        expect(rpc).toHaveBeenCalledTimes(1);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('caches negative results to avoid repeated permission prompts, and re-probes on port/pid change or TTL expiry', async () => {
        let now = 10_000;
        const machine = makeMachine();
        const rpc = vi.fn().mockResolvedValue({ ok: true });
        const fetchImpl = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));

        expect(await probeLocalMachine(machine, { platformOS: 'web', rpc, fetchImpl, now: () => now })).toBe(false);
        expect(isKnownLocalMachine(machine, { platformOS: 'web', now: () => now })).toBe(false);

        // Second call within negative TTL does not re-probe.
        expect(await probeLocalMachine(machine, { platformOS: 'web', rpc, fetchImpl, now: () => now })).toBe(false);
        expect(rpc).toHaveBeenCalledTimes(1);

        // Daemon restart on a new port re-probes immediately.
        fetchImpl.mockResolvedValueOnce(new Response(null, { status: 204 }));
        const restarted = makeMachine({ daemonState: { status: 'running', localProbeVersion: 1, httpPort: 59001, pid: 9001 } });
        expect(await probeLocalMachine(restarted, { platformOS: 'web', rpc, fetchImpl, now: () => now })).toBe(true);
        expect(isKnownLocalMachine(restarted, { platformOS: 'web', now: () => now })).toBe(true);
        expect(rpc).toHaveBeenCalledTimes(2);

        // After negative TTL expires, original key can be re-probed.
        now += 5 * 60 * 1000 + 1;
        fetchImpl.mockResolvedValueOnce(new Response(null, { status: 204 }));
        expect(await probeLocalMachine(machine, { platformOS: 'web', rpc, fetchImpl, now: () => now })).toBe(true);
        expect(rpc).toHaveBeenCalledTimes(3);
    });

    it('treats non-ok RPC or 404 loopback responses as non-local', async () => {
        const machine = makeMachine();
        const rpc = vi.fn().mockResolvedValue({ error: 'unsupported' });
        const fetchImpl = vi.fn();

        expect(await probeLocalMachine(machine, { platformOS: 'web', rpc, fetchImpl })).toBe(false);
        expect(fetchImpl).not.toHaveBeenCalled();

        resetLocalMachineProbeCacheForTests();
        rpc.mockResolvedValue({ ok: true });
        fetchImpl.mockResolvedValue(new Response(null, { status: 404 }));
        expect(await probeLocalMachine(machine, { platformOS: 'web', rpc, fetchImpl })).toBe(false);
        expect(isKnownLocalMachine(machine, { platformOS: 'web' })).toBe(false);
    });
});
