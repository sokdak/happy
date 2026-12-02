import type { FilePreviewResponse } from '@slopus/happy-wire';

export type PagedFilePreviewProps = {
    sessionId: string;
    filePath: string;
    initial: Extract<FilePreviewResponse, { kind: 'chunk' }>;
    onReload: () => void;
};

export default function PagedFilePreview(_props: PagedFilePreviewProps) {
    return null;
}
