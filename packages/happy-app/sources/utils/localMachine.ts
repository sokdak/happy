import { Platform } from 'react-native';
import type { LocalProbeRequest, LocalProbeResponse } from '@slopus/happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import type { Machine } from '@/sync/storageTypes';
import { isMachineOnline } from '@/utils/machineUtils';

const PROBE_TIMEOUT_MS = 1500;
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 32;

type ProbeCacheEntry = {
    local: boolean;
    checkedAt: number;
};

type ProbeDependencies = {
    fetchImpl?: typeof fetch;
    now?: () => number;
    platformOS?: string;
    rpc?: <R, A>(machineId: string, method: string, params: A) => Promise<R>;
    timeoutMs?: number;
};

const probeCache = new Map<string, ProbeCacheEntry>();
const inFlightProbes = new Map<string, Promise<boolean>>();

function createNonce(): string {
    const cryptoObj = globalThis.crypto;
    if (cryptoObj?.getRandomValues) {
        const bytes = new Uint8Array(24);
        cryptoObj.getRandomValues(bytes);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 1) {
            binary += String.fromCharCode(bytes[i]);
        }
        return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    }
    if (cryptoObj?.randomUUID) {
        return cryptoObj.randomUUID().replace(/-/g, '');
    }
    return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
}

function getValidHttpPort(machine: Machine | null | undefined): number | null {
    const port = machine?.daemonState?.httpPort;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
        return null;
    }
    return port;
}

/**
 * Cache key identifying a specific live daemon instance that supports the
 * loopback local-machine probe, or null when the machine cannot be probed.
 */
export function getLocalMachineProbeKey(
    machine: Machine | null | undefined,
    platformOS: string = Platform.OS,
): string | null {
    if (platformOS !== 'web' || !machine || !isMachineOnline(machine)) {
        return null;
    }
    if (machine.daemonState?.localProbeVersion !== 1) {
        return null;
    }
    const port = getValidHttpPort(machine);
    if (port === null) {
        return null;
    }
    const pid = typeof machine.daemonState?.pid === 'number' ? machine.daemonState.pid : '';
    return `${machine.id}:${port}:${pid}`;
}

function setCacheEntry(key: string, entry: ProbeCacheEntry): void {
    probeCache.delete(key);
    while (probeCache.size >= MAX_CACHE_ENTRIES) {
        const oldest = probeCache.keys().next().value;
        if (oldest === undefined) break;
        probeCache.delete(oldest);
    }
    probeCache.set(key, entry);
}

function readValidCacheEntry(key: string, now: number): ProbeCacheEntry | null {
    const entry = probeCache.get(key);
    if (!entry) return null;
    if (!entry.local && now - entry.checkedAt >= NEGATIVE_CACHE_TTL_MS) {
        probeCache.delete(key);
        return null;
    }
    return entry;
}

/**
 * Synchronous check used inside click handlers so window.open stays within
 * the user gesture. Returns true only after a nonce handshake with the
 * machine's loopback control server succeeded for this daemon instance.
 */
export function isKnownLocalMachine(
    machine: Machine | null | undefined,
    deps?: Pick<ProbeDependencies, 'now' | 'platformOS'>,
): boolean {
    const key = getLocalMachineProbeKey(machine, deps?.platformOS);
    if (!key) return false;
    const entry = readValidCacheEntry(key, (deps?.now ?? Date.now)());
    return entry?.local === true;
}

/**
 * Proves whether the browser is running on the same PC as the session's daemon
 * by registering a one-shot nonce over machine RPC and fetching it back from
 * the daemon's 127.0.0.1 control server.
 */
export async function probeLocalMachine(
    machine: Machine | null | undefined,
    deps?: ProbeDependencies,
): Promise<boolean> {
    const now = deps?.now ?? Date.now;
    const key = getLocalMachineProbeKey(machine, deps?.platformOS);
    if (!key || !machine) return false;

    const cached = readValidCacheEntry(key, now());
    if (cached) return cached.local;

    const existing = inFlightProbes.get(key);
    if (existing) return existing;

    const port = getValidHttpPort(machine)!;
    const fetchImpl = deps?.fetchImpl ?? globalThis.fetch;
    const rpc = deps?.rpc ?? ((id, method, params) => apiSocket.machineRPC(id, method, params));
    const timeoutMs = deps?.timeoutMs ?? PROBE_TIMEOUT_MS;

    const promise = (async (): Promise<boolean> => {
        if (typeof fetchImpl !== 'function') {
            setCacheEntry(key, { local: false, checkedAt: now() });
            return false;
        }
        const nonce = createNonce();
        try {
            const rpcResult = await rpc<LocalProbeResponse, LocalProbeRequest>(
                machine.id,
                'local-probe',
                { nonce },
            );
            if (!rpcResult || !('ok' in rpcResult) || rpcResult.ok !== true) {
                setCacheEntry(key, { local: false, checkedAt: now() });
                return false;
            }
        } catch {
            setCacheEntry(key, { local: false, checkedAt: now() });
            return false;
        }

        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        try {
            const requestInit: RequestInit & { targetAddressSpace?: 'local' } = {
                method: 'GET',
                mode: 'cors',
                cache: 'no-store',
                credentials: 'omit',
                signal: controller?.signal,
                targetAddressSpace: 'local',
            };
            const response = await fetchImpl(
                `http://127.0.0.1:${port}/local-probe?nonce=${encodeURIComponent(nonce)}`,
                requestInit,
            );
            const local = response.ok;
            setCacheEntry(key, { local, checkedAt: now() });
            return local;
        } catch {
            setCacheEntry(key, { local: false, checkedAt: now() });
            return false;
        } finally {
            if (timer !== null) clearTimeout(timer);
        }
    })();

    inFlightProbes.set(key, promise);
    try {
        return await promise;
    } finally {
        if (inFlightProbes.get(key) === promise) {
            inFlightProbes.delete(key);
        }
    }
}

export function resetLocalMachineProbeCacheForTests(): void {
    probeCache.clear();
    inFlightProbes.clear();
}
