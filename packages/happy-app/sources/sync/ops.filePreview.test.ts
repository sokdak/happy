import { beforeEach, describe, expect, it, vi } from 'vitest';
import { rigMetadataFixture } from './__testdata__/rigMetadata';
import { sessionFilePreview } from './ops';

const { machineRPC, sessionRPC, getState } = vi.hoisted(() => ({
    machineRPC: vi.fn(),
    sessionRPC: vi.fn(),
    getState: vi.fn(),
}));
vi.mock('./apiSocket', () => ({ apiSocket: { machineRPC, sessionRPC } }));
vi.mock('./sync', () => ({ sync: {} }));
vi.mock('./storage', () => ({ storage: { getState } }));
vi.mock('./rigComposer', () => ({ rigComposerSetMode: vi.fn() }));

const request = { action: 'open', path: '/workspace/notes.txt' } as const;
const content = { kind: 'inline', content: 'YQ==' } as const;

describe('file preview routing', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        getState.mockReturnValue({ sessions: { session: { metadata: { machineId: 'pc' } } }, machines: {} });
    });

    it('opens files from a legacy session without probing a new method or requiring a directory listing', async () => {
        sessionRPC.mockResolvedValue({ success: true, content: 'YQ==' });
        await expect(sessionFilePreview('session', request)).resolves.toEqual(content);
        expect(sessionRPC.mock.calls).toEqual([['session', 'readFile', { path: request.path, preview: request }]]);
    });

    it('does not run an unbounded legacy read during background prefetch', async () => {
        await expect(sessionFilePreview('session', { ...request, inlineOnly: true }, { allowLegacyContent: false }))
            .resolves.toMatchObject({ kind: 'error' });
        expect(sessionRPC).not.toHaveBeenCalled();
    });

    it('lets an updated daemon read for a session with no individual RPC handler', async () => {
        getState.mockReturnValue({
            sessions: { session: { metadata: { machineId: 'pc' } } },
            machines: { pc: { id: 'pc', active: true, daemonState: { filePreviewVersion: 1 } } },
        });
        machineRPC.mockResolvedValue(content);
        await expect(sessionFilePreview('session', request)).resolves.toEqual(content);
        expect(machineRPC).toHaveBeenCalledWith('pc', 'session-file-preview', { sessionId: 'session', request });
        expect(sessionRPC).not.toHaveBeenCalled();
    });

    it('uses the running session if the daemon does not track its workspace', async () => {
        getState.mockReturnValue({
            sessions: { session: { metadata: { machineId: 'pc' } } },
            machines: { pc: { id: 'pc', active: true, daemonState: { filePreviewVersion: 1 } } },
        });
        machineRPC.mockResolvedValue({ kind: 'error', code: 'session-unavailable', message: 'unknown session' });
        sessionRPC.mockResolvedValue({ success: true, preview: content });
        await expect(sessionFilePreview('session', request)).resolves.toEqual(content);
        expect(sessionRPC).toHaveBeenCalledWith('session', 'readFile', { path: request.path, preview: request });
    });

    it('does not bypass a workspace error through a different RPC', async () => {
        getState.mockReturnValue({
            sessions: { session: { metadata: { machineId: 'pc' } } },
            machines: { pc: { id: 'pc', active: true, daemonState: { filePreviewVersion: 1 } } },
        });
        const error = { kind: 'error', message: 'outside the session directory' };
        machineRPC.mockResolvedValue(error);
        await expect(sessionFilePreview('session', request)).resolves.toEqual(error);
        expect(sessionRPC).not.toHaveBeenCalled();
    });

    it('uses the original request shape for a Rig that only advertises readFile', async () => {
        getState.mockReturnValue({ sessions: { session: { metadata: rigMetadataFixture } }, machines: {} });
        sessionRPC.mockResolvedValue({ success: true, content: 'YQ==' });
        await expect(sessionFilePreview('session', request)).resolves.toEqual(content);
        expect(sessionRPC.mock.calls).toEqual([['session', 'readFile', { path: request.path }]]);
    });
});
