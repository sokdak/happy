import * as React from 'react';
import { useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { decodeBase64 } from '@/encryption/base64';
import { sessionFilePreview } from '@/sync/ops';
import { t } from '@/text';
import type { PagedFilePreviewProps } from './PagedFilePreview';

const preloadMargin = 300;

export default function PagedFilePreview({ sessionId, filePath, initial, onReload }: PagedFilePreviewProps) {
    const { theme } = useUnistyles();
    const [pages, setPages] = React.useState([initial]);
    const [loading, setLoading] = React.useState(false);
    const [failure, setFailure] = React.useState<string | null>(null);
    const viewport = React.useRef<HTMLDivElement>(null);
    const focus = React.useRef<HTMLSpanElement>(null);
    const anchor = React.useRef<{ node: Element; position: number } | null>(null);
    const jumpTo = React.useRef<number | null>(null);
    const lastTop = React.useRef(0);
    const pending = React.useRef(false);
    const mounted = React.useRef(false);

    React.useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);

    React.useLayoutEffect(() => {
        const node = viewport.current;
        if (!node) return;
        if (jumpTo.current !== null) {
            const target = node.querySelector('[data-file-chunk="' + jumpTo.current + '"]');
            if (target) node.scrollTop += target.getBoundingClientRect().top - node.getBoundingClientRect().top;
            jumpTo.current = null;
        } else if (anchor.current) {
            const { node: kept, position } = anchor.current;
            node.scrollTop += kept.getBoundingClientRect().top - position;
            anchor.current = null;
        } else if (focus.current) {
            node.scrollTop += focus.current.getBoundingClientRect().top - node.getBoundingClientRect().top - 32;
            focus.current = null;
        }
        lastTop.current = node.scrollTop;
        pending.current = false;
    }, [pages]);

    const load = async (direction: -1 | 1, navigate = false) => {
        const index = direction === 1 ? pages[pages.length - 1].index + 1 : pages[0].index - 1;
        if (pending.current || index < 0 || index >= initial.count) return;
        pending.current = true;
        setLoading(true);
        const result = await sessionFilePreview(sessionId, {
            action: 'chunk', path: filePath, index, version: initial.version,
        });
        const node = viewport.current;
        if (!mounted.current || !node) return;
        setLoading(false);
        if (result.kind !== 'chunk') {
            pending.current = false;
            setFailure(result.kind === 'error' ? result.message : t('files.failedToRead'));
            return;
        }
        const next = direction === 1 ? [...pages, result].slice(-3) : [result, ...pages].slice(0, 3);
        if (navigate) {
            jumpTo.current = index;
        } else if (next[0] !== pages[0]) {
            const keptIndex = direction === 1 ? next[0].index : pages[0].index;
            const kept = node.querySelector('[data-file-chunk="' + keptIndex + '"]');
            if (kept) anchor.current = { node: kept, position: kept.getBoundingClientRect().top };
        }
        setPages(next);
    };

    const scroll = () => {
        const node = viewport.current;
        if (!node) return;
        const delta = node.scrollTop - lastTop.current;
        lastTop.current = node.scrollTop;
        if (delta < -1 && node.scrollTop < preloadMargin) void load(-1);
        else if (delta > 1 && node.scrollHeight - node.scrollTop - node.clientHeight < preloadMargin) void load(1);
    };

    const first = pages[0].index;
    const last = pages[pages.length - 1].index;
    return <div ref={viewport} tabIndex={0} aria-label={filePath} onScroll={failure ? undefined : scroll}
        style={{ flex: 1, minHeight: 0, overflow: 'auto', overflowAnchor: 'none', color: theme.colors.text }}>
        <div style={{ boxSizing: 'border-box', maxWidth: 1000, margin: '0 auto', padding: 16 }}>
            {first > 0 && <button type="button" aria-label="Previous part" disabled={loading || Boolean(failure)} onClick={() => void load(-1, true)}>↑</button>}
            {pages.map(page => <Page key={page.index} page={page} focus={pages.length === 1 ? focus : undefined} />)}
            {last + 1 < initial.count && <button type="button" aria-label="Next part" disabled={loading || Boolean(failure)} onClick={() => void load(1, true)}>↓</button>}
            {loading && <div role="status">{t('common.loading')}</div>}
            {failure && <div role="alert">{failure} <button type="button" onClick={onReload}>{t('files.reload')}</button></div>}
        </div>
    </div>;
}

function Page({ page, focus }: {
    page: PagedFilePreviewProps['initial'];
    focus?: React.RefObject<HTMLSpanElement | null>;
}) {
    const content = React.useMemo(() => new TextDecoder('utf-8', { ignoreBOM: page.index !== 0 })
        .decode(decodeBase64(page.content)), [page]);
    const offset = page.focusOffset;
    return <pre data-file-chunk={page.index} style={{
        margin: 0, fontFamily: Typography.mono().fontFamily, fontSize: 14, lineHeight: '20px',
        whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', tabSize: 4,
    }}>{focus && offset !== undefined ? <>{content.slice(0, offset)}<span ref={focus}>{content.slice(offset)}</span></> : content}</pre>;
}
