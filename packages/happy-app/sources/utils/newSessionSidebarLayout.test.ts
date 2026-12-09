import { describe, expect, it } from 'vitest';
import { getNewSessionSidebarLayout } from './newSessionSidebarLayout';

describe('getNewSessionSidebarLayout', () => {
    it('enables the right sidebar on supported wide web layouts', () => {
        expect(getNewSessionSidebarLayout({
            platform: 'web',
            isMac: false,
            fileDiffsSidebarEnabled: true,
            zenMode: false,
            windowWidth: 1200,
        })).toEqual({
            canShowSidebar: true,
            showSidebar: true,
            sidebarWidth: 360,
        });
    });

    it('disables the sidebar when the setting is off', () => {
        expect(getNewSessionSidebarLayout({
            platform: 'web',
            isMac: false,
            fileDiffsSidebarEnabled: false,
            zenMode: false,
            windowWidth: 1200,
        }).showSidebar).toBe(false);
    });

    it('keeps the desktop layout available while its right sidebar is collapsed', () => {
        expect(getNewSessionSidebarLayout({
            platform: 'web',
            isMac: false,
            fileDiffsSidebarEnabled: true,
            zenMode: false,
            rightSidebarCollapsed: true,
            windowWidth: 1200,
        })).toEqual({
            canShowSidebar: true,
            showSidebar: false,
            sidebarWidth: 360,
        });
    });

    it('restores the expanded sidebar when returning from a narrow layout', () => {
        const input = {
            platform: 'web' as const,
            isMac: false,
            fileDiffsSidebarEnabled: true,
            zenMode: false,
            rightSidebarCollapsed: false,
        };

        expect(getNewSessionSidebarLayout({ ...input, windowWidth: 1099 }).canShowSidebar).toBe(false);
        expect(getNewSessionSidebarLayout({ ...input, windowWidth: 1100 }).showSidebar).toBe(true);
        expect(getNewSessionSidebarLayout({ ...input, windowWidth: 1100, rightSidebarCollapsed: true }).showSidebar).toBe(false);
    });

    it('disables the sidebar in zen mode', () => {
        expect(getNewSessionSidebarLayout({
            platform: 'web',
            isMac: false,
            fileDiffsSidebarEnabled: true,
            zenMode: true,
            windowWidth: 1200,
        }).showSidebar).toBe(false);
    });

    it('disables the sidebar below the minimum width', () => {
        expect(getNewSessionSidebarLayout({
            platform: 'web',
            isMac: false,
            fileDiffsSidebarEnabled: true,
            zenMode: false,
            windowWidth: 1099,
        }).showSidebar).toBe(false);
    });

    it('disables the sidebar on unsupported native platforms', () => {
        expect(getNewSessionSidebarLayout({
            platform: 'ios',
            isMac: false,
            fileDiffsSidebarEnabled: true,
            zenMode: false,
            windowWidth: 1400,
        }).showSidebar).toBe(false);
    });
});
