import * as React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { useUnistyles } from 'react-native-unistyles';
import type { BrowserFrame, BrowserInput, SessionBrowserRequest, SessionBrowserTarget } from '@slopus/happy-wire';
import { apiSocket } from '@/sync/apiSocket';
import { useMachine, useSession } from '@/sync/storage';
import { getSessionBrowserTarget } from '@/utils/sessionBrowserLinks';
import { isMachineOnline } from '@/utils/machineUtils';
import { t } from '@/text';
import { BrowserSurface } from './BrowserSurface.web';

async function call<R>(machineId: string, request: SessionBrowserRequest): Promise<R> {
    const response = await apiSocket.machineRPC<R & { error?: string }, SessionBrowserRequest>(machineId, 'session-browser', request);
    if (response.error) throw new Error(response.error);
    return response;
}

export default function SessionBrowserScreen() {
    const { id, link } = useLocalSearchParams<{ id: string; link: string }>();
    const target = getSessionBrowserTarget(id, link);
    const session = useSession(id);
    const machineId = session?.metadata?.machineId ?? '';
    const machine = useMachine(machineId);
    const focused = useIsFocused();
    const { theme } = useUnistyles();
    const status = !target ? t('sessionBrowser.reopen')
        : !session || !machine ? t('sessionBrowser.noMachine')
        : !isMachineOnline(machine) ? t('sessionBrowser.offline')
        : !machine.daemonState?.sessionBrowserVersion ? t('sessionBrowser.upgrade') : null;
    return <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', color: theme.colors.text, fontFamily: 'inherit' }}>
        {status ? <p role="status" style={{ margin: 16 }}>{status}</p> : focused && target &&
            <Viewer key={link} sessionId={id} machineId={machineId} target={target} />}
    </div>;
}

function Viewer({ sessionId, machineId, target }: { sessionId: string; machineId: string; target: SessionBrowserTarget }) {
    const box = React.useRef<HTMLDivElement>(null);
    const input = React.useRef<((event: BrowserInput) => void) | null>(null);
    const [image, setImage] = React.useState('');
    const [origin, setOrigin] = React.useState('');
    const [error, setError] = React.useState('');
    const [attempt, retry] = React.useReducer(n => n + 1, 0);
    React.useEffect(() => {
        let active = true;
        let tabId: string | undefined;
        let timer: ReturnType<typeof setTimeout>;
        const pending: BrowserInput[] = [];
        let sending = false;
        function stop() {
            if (active) {
                active = false;
                clearTimeout(timer);
                input.current = null;
            }
            if (tabId) {
                void call(machineId, { action: 'close', sessionId, tabId }).catch(() => {});
                tabId = undefined;
            }
        }
        function fail(reason: unknown) {
            if (active) setError(reason instanceof Error ? reason.message : String(reason));
            stop();
        }
        async function flush() {
            if (sending) return;
            sending = true;
            try {
                while (active && tabId && pending.length) {
                    await call(machineId, { action: 'input', sessionId, tabId, input: pending.shift()! });
                }
            } catch (reason) { fail(reason); }
            finally { sending = false; }
        }
        async function frame(since: number) {
            if (!active || !tabId) return;
            try {
                const reply = await call<BrowserFrame>(machineId, { action: 'frame', sessionId, tabId, since });
                if (!active) return;
                setOrigin(reply.origin);
                if (reply.jpeg) setImage('data:image/jpeg;base64,' + reply.jpeg);
                timer = setTimeout(() => { void frame(reply.seq); }, document.hidden ? 5000 : 80);
            } catch (reason) { fail(reason); }
        }
        async function start() {
            setError('');
            setImage('');
            setOrigin('');
            const bounds = box.current!.getBoundingClientRect();
            const opened = await call<{ tabId: string }>(machineId, {
                action: 'open', sessionId, target,
                width: Math.max(240, Math.min(1440, Math.round(bounds.width))),
                height: Math.max(240, Math.min(1200, Math.round(bounds.height))),
            });
            tabId = opened.tabId;
            if (!active) { stop(); return; }
            input.current = event => {
                const last = pending[pending.length - 1];
                if (last?.type === 'scroll' && event.type === 'scroll' && Math.abs(last.dx + event.dx) <= 4000 && Math.abs(last.dy + event.dy) <= 4000) {
                    last.dx += event.dx;
                    last.dy += event.dy;
                } else {
                    pending.push(event);
                }
                void flush();
            };
            void frame(0);
        }
        void start().catch(fail);
        const restore = (event: PageTransitionEvent) => {
            if (event.persisted) {
                setError('');
                retry();
            }
        };
        window.addEventListener('pageshow', restore);
        window.addEventListener('pagehide', stop);
        return () => {
            window.removeEventListener('pageshow', restore);
            window.removeEventListener('pagehide', stop);
            stop();
        };
    }, [sessionId, machineId, target, attempt]);

    const address = target.kind === 'html' ? target.path : origin || new URL(target.url).origin;
    return <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div title={address} dir="ltr" style={{ fontSize: 13, padding: '6px 12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{address}</div>
        {error ? <div role="alert" style={{ padding: 16 }}>{error} <button onClick={() => { setError(''); retry(); }}>{t('common.retry')}</button></div>
            : <BrowserSurface image={image} screenRef={box} send={event => input.current?.(event)} />}
    </div>;
}
