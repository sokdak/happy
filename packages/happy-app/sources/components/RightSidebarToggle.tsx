import * as React from 'react';
import { Pressable } from 'react-native';
import { Octicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';

export const RightSidebarToggle = React.memo(({
    collapsed,
    onPress,
}: {
    collapsed: boolean;
    onPress: () => void;
}) => {
    const { theme } = useUnistyles();
    const label = collapsed ? t('sidebar.expandRightSidebar') : t('sidebar.collapseRightSidebar');

    return (
        <Pressable
            onPress={onPress}
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityState={{ expanded: !collapsed }}
            hitSlop={6}
            style={({ pressed }) => ({
                width: 32,
                height: 32,
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: 6,
                backgroundColor: pressed ? theme.colors.surfacePressed : 'transparent',
            })}
        >
            <Octicons
                name={collapsed ? 'sidebar-expand' : 'sidebar-collapse'}
                size={20}
                color={theme.colors.header.tint}
            />
        </Pressable>
    );
});
