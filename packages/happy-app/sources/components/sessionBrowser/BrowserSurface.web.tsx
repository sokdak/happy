import * as React from 'react';
import type { BrowserInput } from '@slopus/happy-wire';
import { t } from '@/text';

type Point = { x: number; y: number };

function imagePoint(image: HTMLImageElement, clientX: number, clientY: number): Point | null {
    const box = image.getBoundingClientRect();
    const scale = Math.min(box.width / image.naturalWidth, box.height / image.naturalHeight);
    const w = image.naturalWidth * scale;
    const h = image.naturalHeight * scale;
    const x = (clientX - box.left - (box.width - w) / 2) / w;
    const y = (clientY - box.top - (box.height - h) / 2) / h;
    return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
}

const keys = ['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Delete', 'Home', 'End', 'PageUp', 'PageDown'] as const;
const limit = (value: number) => Math.max(-4000, Math.min(4000, value));

export function BrowserSurface({ image, screenRef, send }: {
    image: string;
    screenRef: React.Ref<HTMLDivElement>;
    send: (event: BrowserInput) => void;
}) {
    const [text, setText] = React.useState('');
    const drag = React.useRef<{ id: number; x: number; y: number; scrolling: boolean } | null>(null);
    const pointer = (event: React.PointerEvent<HTMLImageElement>) => imagePoint(event.currentTarget, event.clientX, event.clientY);
    return <>
        <div ref={screenRef} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {image ? <img src={image} alt={t('sessionBrowser.title')} draggable={false} tabIndex={0}
            style={{ display: 'block', flex: '1 1 0', width: '100%', minHeight: 0, objectFit: 'contain', touchAction: 'none', userSelect: 'none' }}
            onPointerDown={event => {
                if (!event.isPrimary || event.button !== 0 || !pointer(event)) return;
                event.currentTarget.focus();
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, scrolling: false };
            }}
            onPointerMove={event => {
                const start = drag.current;
                const point = pointer(event);
                if (!start || start.id !== event.pointerId || !point) return;
                const dx = start.x - event.clientX;
                const dy = start.y - event.clientY;
                if (!start.scrolling && Math.hypot(dx, dy) < 6) return;
                start.scrolling = true;
                start.x = event.clientX;
                start.y = event.clientY;
                send({ type: 'scroll', ...point, dx: limit(dx), dy: limit(dy) });
            }}
            onPointerUp={event => {
                const start = drag.current;
                if (start?.id !== event.pointerId) return;
                drag.current = null;
                const point = pointer(event);
                if (!start.scrolling && point) send({ type: 'click', ...point });
            }}
            onPointerCancel={() => { drag.current = null; }}
            onWheel={event => {
                const point = imagePoint(event.currentTarget, event.clientX, event.clientY);
                const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? event.currentTarget.clientHeight : 1;
                if (point) send({ type: 'scroll', ...point, dx: limit(event.deltaX * unit), dy: limit(event.deltaY * unit) });
            }}
            onKeyDown={event => {
                if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
                const key = keys.find(key => key === event.key);
                // Leave Tab available to move focus to the viewer's text field.
                if (key === 'Tab') return;
                if (key) send({ type: 'key', key });
                else if (event.key.length === 1) send({ type: 'text', text: event.key });
                else return;
                event.preventDefault();
            }} /> : <div role="status" style={{ flex: 1, padding: 16 }}>{t('common.loading')}</div>}
        </div>
        <form style={{ display: 'flex', gap: 6, padding: 8 }} onSubmit={event => {
            event.preventDefault();
            if (text) {
                send({ type: 'text', text });
                setText('');
            }
        }}>
            <input aria-label={t('sessionBrowser.typeText')} placeholder={t('sessionBrowser.typeText')} value={text}
                disabled={!image} maxLength={8192} style={{ flex: 1, minWidth: 0, padding: 7, fontSize: 16 }}
                onChange={event => setText(event.target.value)} />
            <button disabled={!image || !text} type="submit">{t('sessionBrowser.insert')}</button>
            <button disabled={!image} type="button" aria-label="Backspace" onClick={() => send({ type: 'key', key: 'Backspace' })}>⌫</button>
            <button disabled={!image} type="button" aria-label="Enter" onClick={() => send({ type: 'key', key: 'Enter' })}>↵</button>
        </form>
    </>;
}
