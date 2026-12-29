import * as React from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import type { AgentRateLimitRetry } from '@/sync/storageTypes';
import { t } from '@/text';
import {
    formatRateLimitCountdown,
    formatRateLimitTargetTime,
} from './rateLimitRetryBannerModel';

export type RateLimitRetryBannerAction = 'retry_now' | 'cancel';

type RateLimitRetryBannerProps = {
    retry: AgentRateLimitRetry;
    inFlightAction?: RateLimitRetryBannerAction | null;
    onAction?: (action: RateLimitRetryBannerAction) => void;
};

/**
 * Live HTTP 429 throttling notification shown in the session chat window.
 * Counts down to automatic resumption and offers an immediate "Retry now" button
 * plus a cancel control for the scheduled auto-retry.
 */
export const RateLimitRetryBanner = React.memo((props: RateLimitRetryBannerProps) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const { retry, inFlightAction = null, onAction } = props;

    const [now, setNow] = React.useState(() => Date.now());
    React.useEffect(() => {
        setNow(Date.now());
        if (retry.status !== 'waiting') {
            return;
        }
        const timer = setInterval(() => {
            setNow(Date.now());
        }, 1_000);
        return () => clearInterval(timer);
    }, [retry.id, retry.status, retry.retryAt]);

    const isRetrying = retry.status === 'retrying' || inFlightAction === 'retry_now';
    const isCancelling = inFlightAction === 'cancel';
    const controlsDisabled = isRetrying || isCancelling;

    const remainingMs = Math.max(0, retry.retryAt - now);
    const countdown = formatRateLimitCountdown(remainingMs);
    const targetTime = formatRateLimitTargetTime(retry.retryAt, now);

    const titleText = retry.attempt > 1
        ? t('rateLimitRetry.titleWithAttempt', { statusCode: retry.statusCode, attempt: retry.attempt })
        : t('rateLimitRetry.title', { statusCode: retry.statusCode });

    const scheduleText = isRetrying
        ? t('rateLimitRetry.retryingNow')
        : countdown
            ? targetTime
                ? t('rateLimitRetry.autoRetryInWithTime', { countdown, time: targetTime })
                : t('rateLimitRetry.autoRetryIn', { countdown })
            : t('rateLimitRetry.autoRetrySoon');

    return (
        <View
            accessibilityRole="alert"
            style={styles.container}
        >
            <View style={styles.topRow}>
                <View style={styles.icon}>
                    <Ionicons
                        name={isRetrying ? 'refresh-outline' : 'time-outline'}
                        size={18}
                        color={theme.colors.box.warning.text}
                    />
                </View>
                <View style={styles.body}>
                    <Text style={styles.title} numberOfLines={1}>
                        {titleText}
                    </Text>
                    <Text style={styles.schedule} numberOfLines={2}>
                        {scheduleText}
                    </Text>
                    {retry.message ? (
                        <Text style={styles.detail} numberOfLines={2} ellipsizeMode="tail">
                            {retry.message}
                        </Text>
                    ) : null}
                </View>
                {onAction ? (
                    <View style={styles.actions}>
                        <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('rateLimitRetry.retryNow')}
                            accessibilityState={{ disabled: controlsDisabled }}
                            disabled={controlsDisabled}
                            onPress={() => onAction('retry_now')}
                            style={({ pressed }) => [
                                styles.retryButton,
                                {
                                    opacity: controlsDisabled ? 0.65 : pressed ? 0.8 : 1,
                                },
                            ]}
                        >
                            {isRetrying ? (
                                <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                            ) : (
                                <Text style={styles.retryButtonText} numberOfLines={1}>
                                    {t('rateLimitRetry.retryNow')}
                                </Text>
                            )}
                        </Pressable>
                        <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('rateLimitRetry.cancelAutoRetry')}
                            accessibilityState={{ disabled: controlsDisabled }}
                            disabled={controlsDisabled}
                            onPress={() => onAction('cancel')}
                            hitSlop={8}
                            style={({ pressed }) => [
                                styles.cancelButton,
                                {
                                    backgroundColor: pressed ? theme.colors.surfacePressed : 'transparent',
                                    opacity: controlsDisabled ? 0.5 : 1,
                                },
                            ]}
                        >
                            {isCancelling ? (
                                <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                            ) : (
                                <Ionicons name="close" size={16} color={theme.colors.textSecondary} />
                            )}
                        </Pressable>
                    </View>
                ) : null}
            </View>
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        marginBottom: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 14,
        backgroundColor: theme.colors.box.warning.background,
        borderWidth: 1,
        borderColor: theme.colors.box.warning.border,
    },
    topRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
    },
    icon: {
        width: 22,
        alignItems: 'center',
        alignSelf: 'flex-start',
        marginTop: 1,
    },
    body: {
        flex: 1,
        minWidth: 0,
        gap: 2,
    },
    title: {
        fontSize: 13,
        lineHeight: 17,
        color: theme.colors.box.warning.text,
        ...Typography.default('semiBold'),
    },
    schedule: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    detail: {
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    actions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    retryButton: {
        minHeight: 32,
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 16,
        backgroundColor: theme.colors.button.primary.background,
        alignItems: 'center',
        justifyContent: 'center',
    },
    retryButtonText: {
        fontSize: 13,
        lineHeight: 16,
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
    cancelButton: {
        width: 28,
        height: 28,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));
