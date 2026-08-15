'use client';
// src/contexts/VideoUploadContext.tsx
// ─────────────────────────────────────────────────────────────────────────────
// Keeps a large video upload running even if the person navigates to a
// different page within the app (Family → Travel → back, etc.) — this
// works because the Context lives above the page router in the component
// tree, so it never unmounts on navigation. It does NOT survive fully
// closing the browser tab or the device sleeping — see videoUpload.ts for
// why that's a deliberate trade-off for staying at zero cost.
// ─────────────────────────────────────────────────────────────────────────────

import { createContext, useContext, useState, useCallback, ReactNode } from 'react';
import { uploadVideoResumable, VideoUploadHandle } from '@/lib/videoUpload';
import toast from 'react-hot-toast';

export interface ActiveVideoUpload {
  id: string;
  fileName: string;
  percent: number;
  status: 'starting' | 'uploading' | 'finalizing' | 'done' | 'error';
  showBackgroundNotice: boolean; // true once it's been running >2 min
  errorMessage?: string;
  handle?: VideoUploadHandle;
}

export interface StartVideoUploadInput {
  file: File;
  docName: string;
  category: string;
  relatedTo: string;
  section: string;
  subfolder?: string;
  expiryDate: string | null;
  appointmentDateTime: string | null;
  // Set when multiple files in one batch share the same destination
  // folder (see handleUpload in media-files/page.tsx) — the folder was
  // already resolved/created ONCE for the whole batch via
  // /api/drive/resolve-upload-folder, and every file reuses it directly
  // instead of each one racing to resolve it independently (see
  // video-upload-init's own comment for the full race-condition
  // mechanism this prevents). Omitted for single-file uploads, where
  // there's nothing to race against.
  resolvedFolderId?: string;
  resolvedAccountId?: string;
}

interface VideoUploadContextValue {
  uploads: ActiveVideoUpload[];
  startUpload: (input: StartVideoUploadInput) => void;
  dismissUpload: (id: string) => void;
  cancelUpload: (id: string) => void;
}

const VideoUploadContext = createContext<VideoUploadContextValue | null>(null);

const BACKGROUND_NOTICE_DELAY_MS = 2 * 60 * 1000; // 2 minutes, per the original design goal

export function VideoUploadProvider({ children }: { children: ReactNode }) {
  const [uploads, setUploads] = useState<ActiveVideoUpload[]>([]);

  const updateUpload = useCallback((id: string, patch: Partial<ActiveVideoUpload>) => {
    setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, ...patch } : u)));
  }, []);

  const startUpload = useCallback((input: StartVideoUploadInput) => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    setUploads((prev) => [...prev, { id, fileName: input.file.name, percent: 0, status: 'starting', showBackgroundNotice: false }]);

    const backgroundNoticeTimer = setTimeout(() => {
      updateUpload(id, { showBackgroundNotice: true });
      toast('Still uploading — we\'ll email you when it\'s done. Feel free to keep using the app.', { icon: '📹', duration: 6000 });
    }, BACKGROUND_NOTICE_DELAY_MS);

    (async () => {
      try {
        const initRes = await fetch('/api/drive/video-upload-init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: input.file.name,
            mimeType: input.file.type,
            fileSizeBytes: input.file.size,
            docName: input.docName,
            category: input.category,
            relatedTo: input.relatedTo,
            section: input.section,
            subfolder: input.subfolder,
            expiryDate: input.expiryDate,
            appointmentDateTime: input.appointmentDateTime,
            resolvedFolderId: input.resolvedFolderId,
            resolvedAccountId: input.resolvedAccountId,
          }),
        });
        const initData = await initRes.json();
        if (!initRes.ok) throw new Error(initData.error || 'Failed to start upload.');

        updateUpload(id, { status: 'uploading' });

        const handle = uploadVideoResumable(input.file, initData.uploadUrl, (p) => {
          updateUpload(id, { percent: p.percent });
        });
        setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, handle } : u)));

        const { driveFileId } = await handle.promise;

        updateUpload(id, { status: 'finalizing', percent: 100 });

        const finalizeRes = await fetch('/api/drive/video-upload-finalize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pendingUploadId: initData.pendingUploadId, driveFileId, fileSizeBytes: input.file.size }),
        });
        const finalizeData = await finalizeRes.json();
        if (!finalizeRes.ok) throw new Error(finalizeData.error || 'Failed to finalize upload.');

        clearTimeout(backgroundNoticeTimer);
        updateUpload(id, { status: 'done' });
        toast.success(`"${input.docName}" video upload complete!`);
      } catch (err: any) {
        clearTimeout(backgroundNoticeTimer);
        updateUpload(id, { status: 'error', errorMessage: err.message || 'Upload failed.' });
        toast.error(`Video upload failed: ${err.message || 'Please try again.'}`);
      }
    })();
  }, [updateUpload]);

  const dismissUpload = useCallback((id: string) => {
    setUploads((prev) => prev.filter((u) => u.id !== id));
  }, []);

  const cancelUpload = useCallback((id: string) => {
    setUploads((prev) => {
      const target = prev.find((u) => u.id === id);
      target?.handle?.abort();
      return prev.filter((u) => u.id !== id);
    });
  }, []);

  return (
    <VideoUploadContext.Provider value={{ uploads, startUpload, dismissUpload, cancelUpload }}>
      {children}
    </VideoUploadContext.Provider>
  );
}

export function useVideoUpload() {
  const ctx = useContext(VideoUploadContext);
  if (!ctx) throw new Error('useVideoUpload must be used within VideoUploadProvider');
  return ctx;
}
