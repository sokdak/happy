import { z } from 'zod';

export const SessionBrowserTargetSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('url'), url: z.url({ protocol: /^https?$/ }).max(16384) }),
    z.object({ kind: z.literal('html'), path: z.string().min(1).max(8192) }),
]);

const coordinate = z.number().min(0).max(1);
export const BrowserInputSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('click'), x: coordinate, y: coordinate }),
    z.object({ type: z.literal('scroll'), x: coordinate, y: coordinate, dx: z.number().min(-4000).max(4000), dy: z.number().min(-4000).max(4000) }),
    z.object({ type: z.literal('text'), text: z.string().min(1).max(8192) }),
    z.object({ type: z.literal('key'), key: z.enum(['Enter', 'Backspace', 'Tab', 'Shift+Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Delete', 'Home', 'End', 'PageUp', 'PageDown']) }),
]);

const session = { sessionId: z.string().min(1).max(256) };
const tab = { ...session, tabId: z.uuid() };
export const SessionBrowserRequestSchema = z.discriminatedUnion('action', [
    z.object({ ...session, action: z.literal('open'), target: SessionBrowserTargetSchema,
        width: z.number().int().min(240).max(1440), height: z.number().int().min(240).max(1200) }),
    z.object({ ...tab, action: z.literal('frame'), since: z.number().int().nonnegative() }),
    z.object({ ...tab, action: z.literal('input'), input: BrowserInputSchema }),
    z.object({ ...tab, action: z.literal('close') }),
]);

export type SessionBrowserRequest = z.infer<typeof SessionBrowserRequestSchema>;
export type SessionBrowserTarget = z.infer<typeof SessionBrowserTargetSchema>;
export type BrowserInput = z.infer<typeof BrowserInputSchema>;
export type BrowserFrame = { seq: number; jpeg?: string; origin: string };
