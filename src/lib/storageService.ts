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

// 20 MB limit (Google Drive has no practical per-file limit on free tier)
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

export const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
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
 * Progress is simulated (Drive API doesn't stream progress in the browser).
 */
export async function uploadFamilyDoc(
  file: File,
  category: string,
  onProgress?: (pct: number) => void
): Promise<UploadResult> {
  if (file.size > MAX_FILE_BYTES) {
    throw new Error('File too large. Maximum size is 20 MB.');
  }
  if (!ALLOWED_MIME_TYPES.includes(file.type)) {
    throw new Error('Only PDF, JPG, PNG, WEBP, and DOCX files are supported.');
  }

  onProgress?.(10);

  const formData = new FormData();
  formData.append('file',     file);
  formData.append('category', category);
  formData.append('fileName', file.name);

  onProgress?.(30);

  const res = await fetch('/api/drive/upload', {
    method: 'POST',
    body:   formData,
  });

  onProgress?.(80);

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Upload failed' }));
    throw new Error(err.error || 'Upload failed');
  }

  const result = await res.json();
  onProgress?.(100);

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
