import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const previousActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = previousActEnv;
});

vi.mock('react-native', async () => {
    const ReactModule = await import('react');
    const host = (name: string) => (props: any) => ReactModule.createElement(name, props, props.children);
    return {
        ActivityIndicator: host('ActivityIndicator'),
        Platform: { OS: 'web' },
        Pressable: host('Pressable'),
        Text: host('Text'),
        View: host('View'),
    };
});

vi.mock('@expo/vector-icons', async () => {
    const ReactModule = await import('react');
    return {
        Ionicons: (props: any) => ReactModule.createElement('Ionicons', props),
    };
});

vi.mock('@/components/StyledText', async () => {
    const ReactModule = await import('react');
    return {
        Text: (props: any) => ReactModule.createElement('Text', props, props.children),
    };
});

vi.mock('@/constants/Typography', () => ({
    Typography: { default: () => ({}) },
}));

vi.mock('@/text', () => ({
    t: (key: string, params?: Record<string, unknown>) => {
        if (key === 'rateLimitRetry.title') return `Rate limited (${params?.statusCode})`;
        if (key === 'rateLimitRetry.titleWithAttempt') return `Rate limited (${params?.statusCode}) · Attempt #${params?.attempt}`;
        if (key === 'rateLimitRetry.autoRetryInWithTime') return `Auto-retrying in ${params?.countdown} (${params?.time})`;
        if (key === 'rateLimitRetry.autoRetryIn') return `Auto-retrying in ${params?.countdown}`;
        if (key === 'rateLimitRetry.autoRetrySoon') return 'Auto-retrying shortly…';
        if (key === 'rateLimitRetry.retryingNow') return 'Retrying now…';
        if (key === 'rateLimitRetry.retryNow') return 'Retry now';
        if (key === 'rateLimitRetry.cancelAutoRetry') return 'Cancel automatic retry';
        return key;
    },
}));

const mockTheme = vi.hoisted(() => ({
    colors: {
        text: '#000',
        textSecondary: '#666',
        surfacePressed: '#eee',
        box: {
            warning: {
                background: '#FFF8F0',
                border: '#FF9500',
                text: '#FF9500',
            },
        },
        button: {
            primary: {
                background: '#000',
                tint: '#FFF',
            },
        },
    },
}));

vi.mock('react-native-unistyles', () => ({
    StyleSheet: {
        create: (factory: any) => (typeof factory === 'function' ? factory(mockTheme) : factory),
    },
    useUnistyles: () => ({ theme: mockTheme }),
}));

import { RateLimitRetryBanner } from './RateLimitRetryBanner';

function collectTexts(node: any): string[] {
    if (node == null) return [];
    if (typeof node === 'string' || typeof node === 'number') return [String(node)];
    if (Array.isArray(node)) return node.flatMap(collectTexts);
    return collectTexts(node.children);
}

describe('RateLimitRetryBanner', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('renders 429 countdown, ticks live, and triggers retry_now and cancel actions', async () => {
        const start = Date.parse('2026-12-29T05:00:00.000Z');
        vi.setSystemTime(start);
        const onAction = vi.fn();

        let renderer: any;
        await act(async () => {
            renderer = create(
                React.createElement(RateLimitRetryBanner, {
                    retry: {
                        id: 'retry-1',
                        statusCode: 429,
                        status: 'waiting',
                        detectedAt: start,
                        retryAt: start + 45_000,
                        retryAfterMs: 45_000,
                        attempt: 1,
                        provider: 'agy',
                        message: 'Shared Gemini weekly quota exceeded',
                        delaySource: 'provider',
                    },
                    onAction,
                }),
            );
        });

        const initialText = collectTexts(renderer.toJSON()).join(' ');
        expect(initialText).toContain('Rate limited (429)');
        expect(initialText).toContain('Auto-retrying in 45s');
        expect(initialText).toContain('Shared Gemini weekly quota exceeded');
        expect(initialText).toContain('Retry now');

        // Countdown ticks down every second.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5_000);
        });
        const tickedText = collectTexts(renderer.toJSON()).join(' ');
        expect(tickedText).toContain('Auto-retrying in 40s');

        const buttons = renderer.root.findAllByType('Pressable');
        const retryBtn = buttons.find((b: any) => b.props.accessibilityLabel === 'Retry now');
        const cancelBtn = buttons.find((b: any) => b.props.accessibilityLabel === 'Cancel automatic retry');
        expect(retryBtn).toBeTruthy();
        expect(cancelBtn).toBeTruthy();

        await act(async () => {
            retryBtn.props.onPress();
            cancelBtn.props.onPress();
        });
        expect(onAction).toHaveBeenNthCalledWith(1, 'retry_now');
        expect(onAction).toHaveBeenNthCalledWith(2, 'cancel');

        await act(async () => {
            renderer.unmount();
        });
    });

    it('shows retrying state and disables buttons while retrying', async () => {
        const start = Date.parse('2026-12-29T05:00:00.000Z');
        vi.setSystemTime(start);
        let renderer: any;
        await act(async () => {
            renderer = create(
                React.createElement(RateLimitRetryBanner, {
                    retry: {
                        id: 'retry-2',
                        statusCode: 429,
                        status: 'retrying',
                        detectedAt: start,
                        retryAt: start + 30_000,
                        retryAfterMs: 30_000,
                        attempt: 2,
                    },
                    onAction: vi.fn(),
                }),
            );
        });

        const text = collectTexts(renderer.toJSON()).join(' ');
        expect(text).toContain('Rate limited (429) · Attempt #2');
        expect(text).toContain('Retrying now…');
        const buttons = renderer.root.findAllByType('Pressable');
        for (const button of buttons) {
            expect(button.props.disabled).toBe(true);
        }

        await act(async () => {
            renderer.unmount();
        });
    });
});
