// src/lib/storageService.ts
// ─────────────────────────────────────────────────────────────────────────────
// Storage abstraction layer — calls our own Next.js API routes which
// talk to Google Drive server-side. Swap provider by only changing this file
// and the /api/drive/* routes — zero changes to any page or component.
//
// Google Drive free tier:
//   • 15 GB storage (Mayukh's Google account)
//   • No credit card required
//   • Files stored in DuttaFamilyDashboard/ folder in Drive
// ─────────────────────────────────────────────────────────────────────────────

// 4 MB — kept safely under Vercel's hard 4.5MB request-body ceiling.
// This now only applies to true documents (PDF/DOCX) — photos and video
// route through the chunked upload pipeline instead (see videoUpload.ts /
// VideoUploadContext), which has no such ceiling since each individual
// chunk stays small regardless of the whole file's size.
export const MAX_FILE_BYTES = 4 * 1024 * 1024;

// This route is now for true documents only (PDF/DOCX) — photos and video
// go through the chunked pipeline (video-upload-init/chunk/finalize) since
// they can exceed this function's 4MB ceiling.
export const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];

export interface UploadResult {
  viewURL:      string; // Google Drive viewer URL (opens in browser)
  downloadURL:  string; // Direct download URL
  storagePath:  string; // Drive file ID (used for deletion)
  driveAccountId: string; // which connected Drive account this file lives in
}

/**
 * Upload a file to Google Drive via our server-side API route.
 * Uses XMLHttpRequest (not fetch) specifically to get REAL upload progress
 * via xhr.upload.onprogress — fetch() has no equivalent, so the previous
 * version of this function just simulated fake milestone percentages
 * (10% → 30% → 80% → 100%) with no relationship to actual bytes sent.
 */
export async function uploadFamilyDoc(
  file: File,
  category: string,
  onProgress?: (pct: number) => void
): Promise<UploadResult> {
  if (file.size > MAX_FILE_BYTES) {
    throw new Error('File too large. Maximum size is 4 MB.');
  }
  if (!ALLOWED_MIME_TYPES.includes(file.type)) {
    throw new Error('Only PDF, JPG, PNG, WEBP, DOCX, MP4, MOV, and WEBM files are supported.');
  }

  const formData = new FormData();
  formData.append('file',     file);
  formData.append('category', category);
  formData.append('fileName', file.name);

  const result = await new Promise<any>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/drive/upload');

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) {
        // Cap at 99 until the server actually confirms success below —
        // "100% sent" isn't the same as "upload finished processing".
        onProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)));
      }
    };

    xhr.onload = () => {
      let data: any = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* handled by status check below */ }
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(100);
        resolve(data);
      } else {
        reject(new Error(data.error || 'Upload failed'));
      }
    };
    xhr.onerror = () => reject(new Error('Network error during upload'));

    xhr.send(formData);
  });

  return {
    viewURL: result.viewURL,
    downloadURL: result.downloadURL,
    storagePath: result.fileId,
    driveAccountId: result.driveAccountId || 'default',
  };
}

/**
 * Delete a file from Google Drive by its file ID (stored as storagePath).
 * Only callable by admin — enforced at UI + Firestore rule level.
 */
export async function deleteFamilyDoc(storagePath: string, driveAccountId?: string): Promise<void> {
  const res = await fetch('/api/drive/delete', {
    method:  'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ fileId: storagePath, driveAccountId }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Delete failed' }));
    throw new Error(err.error || 'Delete failed');
  }
}
