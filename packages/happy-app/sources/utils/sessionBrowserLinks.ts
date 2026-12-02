import type { SessionBrowserTarget } from '@slopus/happy-wire';
import { randomUUID } from 'expo-crypto';

// Only a link selected in this tab can open a browser on a daemon. Keep local paths and URL
// queries out of route history, referrers and links copied from the Happy address bar.
const links = new Map<string, { sessionId: string; target: SessionBrowserTarget }>();

export function createSessionBrowserRoute(sessionId: string, target: SessionBrowserTarget) {
    const id = randomUUID();
    if (links.size >= 32) links.delete(links.keys().next().value!);
    links.set(id, { sessionId, target });
    return '/session/' + encodeURIComponent(sessionId) + '/browser?link=' + id;
}

export function getSessionBrowserTarget(sessionId: string, id: string) {
    const link = links.get(id);
    return link?.sessionId === sessionId ? link.target : null;
}
