// src/lib/videoUpload.ts
// ─────────────────────────────────────────────────────────────────────────────
// Uploads a video file in chunks, relayed through our own server to Google
// Drive's resumable upload session (see /api/drive/video-upload-chunk).
//
// Why not upload directly from the browser to Google? We tried that first
// — it's the theoretically "ideal" zero-hop design — but Google's upload
// endpoint doesn't send CORS headers for arbitrary browser origins, so the
// browser blocks the response even when Google actually received the data
// successfully. Routing each small chunk through our own server sidesteps
// that entirely (CORS only applies to browser-to-third-party calls, never
// to our server's own outbound requests), at the cost of one extra hop.
//
// Chunk size is kept comfortably under Vercel's hard 4.5MB per-request
// limit, and must be a multiple of 256 KiB per Google's resumable upload
// spec (except the final chunk).
//
// IMPORTANT LIMITATION (by design, given the zero-cost constraint): this
// upload only continues while this browser tab stays open — backgrounded
// or navigated within the app is fine, but fully closing the browser or
// the device sleeping will stop it. True background completion after
// closing everything would need an always-on server component, which
// isn't available on serverless hosting for free.
// ─────────────────────────────────────────────────────────────────────────────

const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB — safely under Vercel's 4.5MB request limit
const MAX_RETRIES_PER_CHUNK = 4;

export interface VideoUploadProgress {
  uploadedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface VideoUploadHandle {
  promise: Promise<{ driveFileId: string }>;
  abort: () => void;
}

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Uploads one chunk via XMLHttpRequest rather than fetch() specifically to
 * get real-time upload progress — fetch() has no equivalent to
 * xhr.upload.onprogress, so with fetch() alone, progress can only ever be
 * reported once per whole chunk (a coarse jump), never smoothly within one.
 */
function putChunkWithProgress(
  uploadUrl: string,
  contentRange: string,
  chunk: Blob,
  chunkStartByte: number,
  totalBytes: number,
  signal: AbortSignal,
  onChunkProgress: (uploadedBytes: number) => void
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', '/api/drive/video-upload-chunk');
    xhr.setRequestHeader('X-Drive-Upload-Url', uploadUrl);
    xhr.setRequestHeader('Content-Range', contentRange);

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        onChunkProgress(Math.min(chunkStartByte + e.loaded, totalBytes));
      }
    };

    xhr.onload = () => {
      let body: any = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* ignore parse failure, handled by caller */ }
      resolve({ status: xhr.status, body });
    };
    xhr.onerror = () => reject(new Error('Network error during chunk upload'));
    xhr.onabort = () => reject(new Error('Upload cancelled'));

    signal.addEventListener('abort', () => xhr.abort());

    xhr.send(chunk);
  });
}

export function uploadVideoResumable(
  file: File,
  uploadUrl: string,
  onProgress: (p: VideoUploadProgress) => void
): VideoUploadHandle {
  const controller = new AbortController();
  const totalBytes = file.size;

  const promise = (async () => {
    let uploadedBytes = 0;

    while (uploadedBytes < totalBytes) {
      const chunkEnd = Math.min(uploadedBytes + CHUNK_SIZE, totalBytes);
      const chunk = file.slice(uploadedBytes, chunkEnd);

      let attempt = 0;
      let chunkDone = false;

      while (!chunkDone && attempt < MAX_RETRIES_PER_CHUNK) {
        try {
          const contentRange = `bytes ${uploadedBytes}-${chunkEnd - 1}/${totalBytes}`;
          const { status, body: data } = await putChunkWithProgress(
            uploadUrl,
            contentRange,
            chunk,
            uploadedBytes,
            totalBytes,
            controller.signal,
            (bytesSoFar) => {
              // Fires many times DURING this one chunk's transfer — this is
              // what makes the progress bar move smoothly instead of
              // jumping only at chunk boundaries.
              onProgress({
                uploadedBytes: bytesSoFar,
                totalBytes,
                percent: Math.min(99, Math.round((bytesSoFar / totalBytes) * 100)),
              });
            }
          );

          if (status < 200 || status >= 300) {
            throw new Error(data.error || `Chunk relay failed (${status})`);
          }

          if (data.done) {
            onProgress({ uploadedBytes: totalBytes, totalBytes, percent: 100 });
            return { driveFileId: data.fileId as string };
          }

          // Not done yet — trust Google's own reported position (via our
          // relay) over our own bookkeeping, in case they ever disagree.
          if (data.range) {
            const match = String(data.range).match(/bytes=0-(\d+)/);
            if (match) uploadedBytes = parseInt(match[1], 10) + 1;
            else uploadedBytes = chunkEnd;
          } else {
            uploadedBytes = chunkEnd;
          }
          chunkDone = true;
        } catch (err: any) {
          if (controller.signal.aborted) throw new Error('Upload cancelled');
          attempt++;
          if (attempt >= MAX_RETRIES_PER_CHUNK) {
            throw new Error(`Upload failed after ${MAX_RETRIES_PER_CHUNK} attempts: ${err.message}`);
          }
          await sleep(1000 * 2 ** attempt); // exponential backoff: 2s, 4s, 8s
        }
      }

      onProgress({
        uploadedBytes,
        totalBytes,
        percent: Math.min(99, Math.round((uploadedBytes / totalBytes) * 100)),
      });
    }

    // Shouldn't normally be reached (the loop returns once Google reports
    // done), but as a safety net:
    throw new Error('Upload ended unexpectedly before completion was confirmed.');
  })();

  return { promise, abort: () => controller.abort() };
}
