'use client';
// src/components/media/DocumentViewerModal.tsx
// ─────────────────────────────────────────────────────────────────────────────
// A genuine in-app "view only" document viewer — renders PDF pages onto a
// canvas directly (via pdfjs-dist, already a dependency for the
// expiry-date scanner), images via a plain <img>, and video via a native
// <video> element, rather than handing the file off to the browser/OS
// (which is what caused the popup-blocking and inconsistent-preview
// issues on mobile). Works identically online or from an offline-cached
// blob, since it only ever needs the raw bytes.
//
// PDF pages render ONE AT A TIME onto a single reused canvas, with
// Prev/Next navigation, rather than stacking every page into its own
// permanent canvas. This isn't just a style choice — iOS Safari enforces
// a hard cumulative canvas-memory ceiling (historically ~224–384MB
// across every canvas alive on the page at once, on top of a ~16.7M
// pixel limit per single canvas). A multi-page or high-resolution
// scanned document could blow past that ceiling with every page rendered
// simultaneously, even though desktop browsers don't enforce anything
// similar — which is exactly why this failed only on mobile. Keeping at
// most one page's canvas alive at a time sidesteps the limit entirely.
//
// Downloading is a deliberate, separate action (a button here), not
// something that happens just from viewing.
// ─────────────────────────────────────────────────────────────────────────────

import { useEffect, useRef, useState } from 'react';

interface DocumentViewerModalProps {
  // Nullable specifically for the streaming-video case (see
  // videoStreamUrl below) — there is no Blob at all in that case, since
  // the whole point is to avoid downloading the file before playback.
  blob: Blob | null;
  mimeType: string;
  docName: string;
  fileName?: string | null;
  onClose: () => void;
  // When set, video plays by streaming directly from this URL (typically
  // /api/drive/download?...&inline=1, which now supports HTTP Range
  // requests) instead of requiring the file already downloaded into
  // `blob` — this is the normal ONLINE video path, since a <video>
  // element is designed to request only the bytes it needs as playback
  // progresses. Ignored for non-video mime types. Falls back to the
  // blob-based path below when omitted (e.g. an already fully-downloaded
  // offline-cached video, where there's no live server to stream from).
  videoStreamUrl?: string;
}

const PDF_MIME = 'application/pdf';
const IMAGE_MIME_PREFIX = 'image/';
const VIDEO_MIME_PREFIX = 'video/';
// Comfortably under iOS Safari's ~16.7M pixel single-canvas limit even
// for a tall page — this is about rendering quality/legibility, not the
// memory ceiling itself (that's handled by only ever having one canvas
// alive, regardless of size).
const MAX_RENDER_WIDTH = 900;

export default function DocumentViewerModal({ blob, mimeType, docName, fileName, onClose, videoStreamUrl }: DocumentViewerModalProps) {
  const [pdfDoc, setPdfDoc] = useState<any>(null);
  const [pageCount, setPageCount] = useState<number | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [renderingPdf, setRenderingPdf] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const isPdf = mimeType === PDF_MIME;
  const isImage = mimeType.startsWith(IMAGE_MIME_PREFIX);
  const isVideo = mimeType.startsWith(VIDEO_MIME_PREFIX);
  const isPreviewable = isPdf || isImage || isVideo;

  // A blob URL is only needed for images (always) or video WITHOUT a
  // streaming URL (the offline-cached-video fallback case) — when
  // videoStreamUrl is provided, playback reads directly from that URL
  // instead, and there may be no blob at all to make a URL from.
  const needsBlobUrl = isImage || (isVideo && !videoStreamUrl);
  useEffect(() => {
    if (!needsBlobUrl || !blob) return;
    const url = URL.createObjectURL(blob);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- derives the preview URL from the blob prop, revoked in the cleanup below
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [blob, needsBlobUrl]);

  // Load the PDF document once (cheap — just parses structure, doesn't
  // render anything yet).
  useEffect(() => {
    if (!isPdf) return;
    let cancelled = false;

    (async () => {
      setPdfError(null);
      try {
        // A PDF always arrives via the blob-based path (there's no
        // streaming path for PDFs, only for video) — this null check
        // exists solely because `blob` is typed nullable now to
        // accommodate the streaming-video case elsewhere in this file.
        if (!blob) return;

        const pdfjsLib = await import('pdfjs-dist');
        const { getPdfWorkerBlobUrl } = await import('@/lib/offlineCache');
        // Explicitly cached via the Cache API (same mechanism used for
        // offline documents) — not just served from our own origin and
        // left to the browser's implicit HTTP caching, which isn't
        // guaranteed to have kept a copy by the time we're offline,
        // especially in dev mode where static asset caching is unreliable.
        pdfjsLib.GlobalWorkerOptions.workerSrc = await getPdfWorkerBlobUrl(pdfjsLib.version);

        const arrayBuffer = await blob.arrayBuffer();
        const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        if (cancelled) return;
        setPdfDoc(pdf);
        setPageCount(pdf.numPages);
        setCurrentPage(1);
      } catch (err: any) {
        if (!cancelled) setPdfError('Could not load this PDF for preview. Try downloading it instead.');
        console.error('[DocumentViewerModal] PDF load failed', err);
      }
    })();

    return () => { cancelled = true; };
  }, [blob, isPdf]);

  // Renders ONLY the current page, onto the SAME reused canvas — the
  // previous page's pixels are simply overwritten, so at most one
  // page's worth of canvas memory is ever alive.
  useEffect(() => {
    if (!pdfDoc || !canvasRef.current) return;
    let cancelled = false;

    (async () => {
      setRenderingPdf(true);
      setPdfError(null);
      try {
        const page = await pdfDoc.getPage(currentPage);
        if (cancelled) return;

        const unscaled = page.getViewport({ scale: 1 });
        const scale = Math.min(MAX_RENDER_WIDTH / unscaled.width, 1.5);
        const viewport = page.getViewport({ scale });

        const canvas = canvasRef.current;
        if (!canvas) return;
        canvas.width = viewport.width;
        canvas.height = viewport.height;

        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvas, canvasContext: ctx, viewport }).promise;
        }
      } catch (err: any) {
        if (!cancelled) setPdfError('Could not render this page. Try downloading the document instead.');
        console.error('[DocumentViewerModal] Page render failed', err);
      } finally {
        if (!cancelled) setRenderingPdf(false);
      }
    })();

    return () => { cancelled = true; };
  }, [pdfDoc, currentPage]);

  const handleDownload = () => {
    // Streaming video has no blob at all (that's the whole point — see
    // videoStreamUrl) — download that case via the same URL instead,
    // which correctly forces a real Save As when `inline=1` is dropped.
    if (!blob) {
      if (!videoStreamUrl) return;
      const a = document.createElement('a');
      a.href = videoStreamUrl.replace('&inline=1', '');
      a.download = fileName || docName || 'download';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || docName || 'download';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-3 md:p-6"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100 shrink-0">
          <div className="min-w-0">
            <p className="font-display font-bold text-navy-700 text-sm truncate">{docName}</p>
            {isPdf && pageCount && <p className="text-xs text-gray-400 font-body">Page {currentPage} of {pageCount}</p>}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button onClick={handleDownload}
              className="px-3 py-1.5 text-xs font-semibold font-body rounded-lg bg-navy-50 text-navy-700 border border-navy-200 hover:bg-navy-100 transition-colors">
              ⬇ Download
            </button>
            <button onClick={onClose}
              className="w-8 h-8 flex items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-600 transition-colors">
              ✕
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto bg-gray-100 p-3 md:p-5">
          {isImage && previewUrl && (
            <img src={previewUrl} alt={docName} className="max-w-full mx-auto rounded-lg shadow" />
          )}

          {isVideo && (videoStreamUrl || previewUrl) && (
            <video
              src={videoStreamUrl || previewUrl || undefined}
              controls
              playsInline
              className="max-w-full max-h-[70vh] mx-auto rounded-lg shadow block"
            >
              Your browser does not support video playback.
            </video>
          )}

          {isPdf && (
            <>
              {renderingPdf && (
                <p className="text-center text-sm text-gray-400 font-body py-2">Rendering…</p>
              )}
              {pdfError && (
                <div className="text-center py-8">
                  <p className="text-sm text-red-500 font-body mb-3">{pdfError}</p>
                  <button onClick={handleDownload}
                    className="px-4 py-2 text-sm font-semibold font-body rounded-lg bg-navy-700 text-white">
                    ⬇ Download instead
                  </button>
                </div>
              )}
              {!pdfError && (
                <canvas
                  ref={canvasRef}
                  className="block mx-auto shadow"
                  style={{ maxWidth: '100%', height: 'auto' }}
                />
              )}
            </>
          )}

          {!isPreviewable && (
            <div className="text-center py-12">
              <div className="text-4xl mb-3">📄</div>
              <p className="text-sm text-gray-500 font-body mb-1">Preview isn&apos;t available for this file type.</p>
              <p className="text-xs text-gray-400 font-body mb-4">Word, PowerPoint, and Excel files don&apos;t have a built-in browser preview — download to open it in the matching app.</p>
              <button onClick={handleDownload}
                className="px-4 py-2 text-sm font-semibold font-body rounded-lg bg-navy-700 text-white">
                ⬇ Download
              </button>
            </div>
          )}
        </div>

        {/* Page navigation — PDFs with more than one page only */}
        {isPdf && pageCount && pageCount > 1 && (
          <div className="flex items-center justify-center gap-3 px-4 py-2.5 border-t border-gray-100 shrink-0">
            <button
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              disabled={currentPage <= 1 || renderingPdf}
              className="px-3 py-1.5 text-xs font-semibold font-body rounded-lg bg-navy-50 text-navy-700 border border-navy-200 disabled:opacity-40 hover:bg-navy-100 transition-colors"
            >
              ← Prev
            </button>
            <span className="text-xs text-gray-500 font-body">{currentPage} / {pageCount}</span>
            <button
              onClick={() => setCurrentPage((p) => Math.min(pageCount, p + 1))}
              disabled={currentPage >= pageCount || renderingPdf}
              className="px-3 py-1.5 text-xs font-semibold font-body rounded-lg bg-navy-50 text-navy-700 border border-navy-200 disabled:opacity-40 hover:bg-navy-100 transition-colors"
            >
              Next →
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
