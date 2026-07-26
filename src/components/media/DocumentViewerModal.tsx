'use client';
// src/components/media/DocumentViewerModal.tsx
// ─────────────────────────────────────────────────────────────────────────────
// A genuine in-app "view only" document viewer — renders PDF pages onto
// canvas elements directly (via pdfjs-dist, already a dependency for the
// expiry-date scanner) and images via a plain <img>, rather than handing
// the file off to the browser/OS (which is what caused the popup-blocking
// and inconsistent-preview issues on mobile). Works identically online or
// from an offline-cached blob, since it only ever needs the raw bytes.
//
// Downloading is a deliberate, separate action (a button here), not
// something that happens just from viewing.
// ─────────────────────────────────────────────────────────────────────────────

import { useEffect, useRef, useState } from 'react';

interface DocumentViewerModalProps {
  blob: Blob;
  mimeType: string;
  docName: string;
  fileName?: string | null;
  onClose: () => void;
}

const PDF_MIME = 'application/pdf';
const IMAGE_MIME_PREFIX = 'image/';

export default function DocumentViewerModal({ blob, mimeType, docName, fileName, onClose }: DocumentViewerModalProps) {
  const [pdfPageCount, setPdfPageCount] = useState<number | null>(null);
  const [renderingPdf, setRenderingPdf] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [imgUrl, setImgUrl] = useState<string | null>(null);

  const isPdf = mimeType === PDF_MIME;
  const isImage = mimeType.startsWith(IMAGE_MIME_PREFIX);
  const isPreviewable = isPdf || isImage;

  // Images — just a blob URL, no library needed.
  useEffect(() => {
    if (!isImage) return;
    const url = URL.createObjectURL(blob);
    setImgUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [blob, isImage]);

  // PDFs — render every page onto its own canvas, stacked and scrollable.
  useEffect(() => {
    if (!isPdf) return;
    let cancelled = false;

    (async () => {
      setRenderingPdf(true);
      setPdfError(null);
      try {
        const pdfjsLib = await import('pdfjs-dist');
        const { getPdfWorkerBlobUrl } = await import('@/lib/offlineCache');
        // Explicitly cached via the Cache API (same mechanism used for
        // offline documents) — not just served from our own origin and
        // left to the browser's implicit HTTP caching, which isn't
        // guaranteed to have kept a copy by the time we're offline,
        // especially in dev mode where static asset caching is unreliable.
        pdfjsLib.GlobalWorkerOptions.workerSrc = await getPdfWorkerBlobUrl();

        const arrayBuffer = await blob.arrayBuffer();
        const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        if (cancelled) return;
        setPdfPageCount(pdf.numPages);

        const container = containerRef.current;
        if (!container) return;
        container.innerHTML = '';

        for (let i = 1; i <= pdf.numPages; i++) {
          if (cancelled) return;
          const page = await pdf.getPage(i);
          // Fit to a comfortable reading width — recalculated per page in
          // case pages have different native sizes.
          const unscaled = page.getViewport({ scale: 1 });
          const targetWidth = Math.min(container.clientWidth || 700, 900);
          const scale = targetWidth / unscaled.width;
          const viewport = page.getViewport({ scale });

          const canvas = document.createElement('canvas');
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          canvas.style.width = '100%';
          canvas.style.maxWidth = `${viewport.width}px`;
          canvas.style.display = 'block';
          canvas.style.margin = '0 auto 12px';
          canvas.style.boxShadow = '0 1px 4px rgba(0,0,0,0.15)';
          container.appendChild(canvas);

          const ctx = canvas.getContext('2d');
          if (ctx) await page.render({ canvas, canvasContext: ctx, viewport }).promise;
        }
      } catch (err: any) {
        if (!cancelled) setPdfError('Could not render this PDF for preview. Try downloading it instead.');
        console.error('[DocumentViewerModal] PDF render failed', err);
      } finally {
        if (!cancelled) setRenderingPdf(false);
      }
    })();

    return () => { cancelled = true; };
  }, [blob, isPdf]);

  const handleDownload = () => {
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
            {isPdf && pdfPageCount && <p className="text-xs text-gray-400 font-body">{pdfPageCount} page{pdfPageCount > 1 ? 's' : ''}</p>}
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
          {isImage && imgUrl && (
            <img src={imgUrl} alt={docName} className="max-w-full mx-auto rounded-lg shadow" />
          )}

          {isPdf && (
            <>
              {renderingPdf && (
                <p className="text-center text-sm text-gray-400 font-body py-8">Rendering PDF…</p>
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
              <div ref={containerRef} />
            </>
          )}

          {!isPreviewable && (
            <div className="text-center py-12">
              <div className="text-4xl mb-3">📄</div>
              <p className="text-sm text-gray-500 font-body mb-1">Preview isn't available for this file type.</p>
              <p className="text-xs text-gray-400 font-body mb-4">Word, PowerPoint, and Excel files don't have a built-in browser preview — download to open it in the matching app.</p>
              <button onClick={handleDownload}
                className="px-4 py-2 text-sm font-semibold font-body rounded-lg bg-navy-700 text-white">
                ⬇ Download
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
