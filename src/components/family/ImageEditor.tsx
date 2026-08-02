'use client';
// src/components/family/ImageEditor.tsx
// ─────────────────────────────────────────────────────────────────────────────
// Lightweight crop + resize tool for images before upload, shown inline on
// the Family page's upload form when the selected file is a photo. Built
// with plain <canvas> and pointer events — no external cropping library,
// keeping the dependency footprint small.
//
// Flow: drag the crop box to reposition, drag a corner handle to resize,
// use the scale slider to shrink the final output, then "Apply" bakes both
// into a new File that replaces the original selection.
// ─────────────────────────────────────────────────────────────────────────────

import { useState, useRef, useEffect, useCallback } from 'react';

interface CropBox { x: number; y: number; width: number; height: number }

const DISPLAY_MAX_WIDTH = 380;
const HANDLE_SIZE = 14;
const MIN_CROP_SIZE = 30;

interface ImageEditorProps {
  file: File;
  onApply: (editedFile: File) => void;
  onCancel: () => void;
}

export default function ImageEditor({ file, onApply, onCancel }: ImageEditorProps) {
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const [displaySize, setDisplaySize] = useState({ width: 0, height: 0 });
  const [crop, setCrop] = useState<CropBox>({ x: 0, y: 0, width: 0, height: 0 });
  const [scalePct, setScalePct] = useState(100);
  const [dragMode, setDragMode] = useState<null | 'move' | 'nw' | 'ne' | 'sw' | 'se'>(null);
  const dragStart = useRef({ mouseX: 0, mouseY: 0, box: { x: 0, y: 0, width: 0, height: 0 } });
  const imgRef = useRef<HTMLImageElement>(null);

  // Load the file into an <img> to read its natural dimensions
  useEffect(() => {
    const url = URL.createObjectURL(file);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- derives the preview URL from the file prop, revoked in the cleanup below
    setImgUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const handleImgLoad = useCallback(() => {
    const img = imgRef.current;
    if (!img) return;
    const nw = img.naturalWidth, nh = img.naturalHeight;
    const dw = Math.min(DISPLAY_MAX_WIDTH, nw);
    const dh = Math.round((dw / nw) * nh);
    setNaturalSize({ width: nw, height: nh });
    setDisplaySize({ width: dw, height: dh });
    // Start with the crop box covering the whole image
    setCrop({ x: 0, y: 0, width: dw, height: dh });
  }, []);

  const clampBox = (box: CropBox): CropBox => {
    let { x, y, width, height } = box;
    width = Math.max(MIN_CROP_SIZE, Math.min(width, displaySize.width));
    height = Math.max(MIN_CROP_SIZE, Math.min(height, displaySize.height));
    x = Math.max(0, Math.min(x, displaySize.width - width));
    y = Math.max(0, Math.min(y, displaySize.height - height));
    return { x, y, width, height };
  };

  const onPointerDown = (mode: typeof dragMode) => (e: React.PointerEvent) => {
    e.preventDefault();
    (e.target as Element).setPointerCapture(e.pointerId);
    setDragMode(mode);
    // eslint-disable-next-line react-hooks/refs -- this runs inside a pointerdown event handler, not during render
    dragStart.current = { mouseX: e.clientX, mouseY: e.clientY, box: { ...crop } };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!dragMode) return;
    const dx = e.clientX - dragStart.current.mouseX;
    const dy = e.clientY - dragStart.current.mouseY;
    const start = dragStart.current.box;

    if (dragMode === 'move') {
      setCrop(clampBox({ ...start, x: start.x + dx, y: start.y + dy }));
    } else {
      let { x, y, width, height } = start;
      if (dragMode === 'se') { width += dx; height += dy; }
      if (dragMode === 'sw') { x += dx; width -= dx; height += dy; }
      if (dragMode === 'ne') { y += dy; width += dx; height -= dy; }
      if (dragMode === 'nw') { x += dx; y += dy; width -= dx; height -= dy; }
      setCrop(clampBox({ x, y, width, height }));
    }
  };

  const onPointerUp = () => setDragMode(null);

  const resetCrop = () => {
    setCrop({ x: 0, y: 0, width: displaySize.width, height: displaySize.height });
    setScalePct(100);
  };

  const applyEdits = () => {
    if (!imgRef.current || displaySize.width === 0) return;
    const ratio = naturalSize.width / displaySize.width;

    // Convert crop box from displayed pixels back to the image's real pixels
    const sx = crop.x * ratio, sy = crop.y * ratio;
    const sw = crop.width * ratio, sh = crop.height * ratio;

    const outW = Math.max(1, Math.round(sw * (scalePct / 100)));
    const outH = Math.max(1, Math.round(sh * (scalePct / 100)));

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(imgRef.current, sx, sy, sw, sh, 0, 0, outW, outH);

    canvas.toBlob((blob) => {
      if (!blob) return;
      const edited = new File([blob], file.name, { type: file.type || 'image/jpeg' });
      onApply(edited);
    }, file.type || 'image/jpeg', 0.92);
  };

  const isCropped = crop.width < displaySize.width || crop.height < displaySize.height || crop.x > 0 || crop.y > 0;

  return (
    <div className="bg-gray-50 rounded-xl p-4 border border-gray-200">
      <div className="flex items-center justify-between mb-3">
        <p className="text-xs font-semibold font-body text-navy-700">✂️ Crop &amp; resize</p>
        <button onClick={onCancel} className="text-gray-400 hover:text-gray-600 text-xs font-body">✕ Close</button>
      </div>

      {imgUrl && (
        <div
          className="relative mx-auto touch-none select-none"
          style={{ width: displaySize.width || DISPLAY_MAX_WIDTH, height: displaySize.height || 240 }}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            ref={imgRef}
            src={imgUrl}
            alt="Editing preview"
            onLoad={handleImgLoad}
            className="absolute inset-0 w-full h-full object-contain pointer-events-none"
            draggable={false}
          />
          {/* Dim overlay outside the crop box */}
          {displaySize.width > 0 && (
            <>
              <div className="absolute inset-0 bg-black/40 pointer-events-none"
                style={{ clipPath: `polygon(0 0, 0 100%, ${crop.x}px 100%, ${crop.x}px ${crop.y}px, ${crop.x + crop.width}px ${crop.y}px, ${crop.x + crop.width}px ${crop.y + crop.height}px, ${crop.x}px ${crop.y + crop.height}px, ${crop.x}px 100%, 100% 100%, 100% 0)` }}
              />
              {/* Crop box */}
              <div
                onPointerDown={onPointerDown('move')}
                className="absolute border-2 border-white shadow-[0_0_0_1px_rgba(26,43,74,0.6)] cursor-move"
                style={{ left: crop.x, top: crop.y, width: crop.width, height: crop.height }}
              >
                {(['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
                  <div
                    key={corner}
                    onPointerDown={(e) => { e.stopPropagation(); onPointerDown(corner)(e); }}
                    className="absolute bg-white border border-navy-500 rounded-full"
                    style={{
                      width: HANDLE_SIZE, height: HANDLE_SIZE,
                      top: corner.includes('n') ? -HANDLE_SIZE / 2 : undefined,
                      bottom: corner.includes('s') ? -HANDLE_SIZE / 2 : undefined,
                      left: corner.includes('w') ? -HANDLE_SIZE / 2 : undefined,
                      right: corner.includes('e') ? -HANDLE_SIZE / 2 : undefined,
                      cursor: corner === 'nw' || corner === 'se' ? 'nwse-resize' : 'nesw-resize',
                    }}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      )}

      <div className="mt-4">
        <div className="flex items-center justify-between mb-1">
          <label className="text-xs font-medium text-gray-700 font-body">Resize output</label>
          <span className="text-xs text-gray-400 font-body">{scalePct}%</span>
        </div>
        <input
          type="range" min={10} max={100} step={5} value={scalePct}
          onChange={(e) => setScalePct(Number(e.target.value))}
          className="w-full accent-navy-700"
        />
      </div>

      <div className="flex gap-2 mt-4">
        <button onClick={applyEdits}
          className="flex-1 py-2 bg-navy-700 text-white rounded-xl font-semibold font-body text-xs hover:bg-navy-900 transition-all">
          ✓ Apply {isCropped ? 'crop' : ''} {scalePct !== 100 ? `& resize to ${scalePct}%` : ''}
        </button>
        <button onClick={resetCrop}
          className="px-4 py-2 text-gray-500 border border-gray-200 rounded-xl font-semibold font-body text-xs hover:bg-white transition-all">
          Reset
        </button>
      </div>
    </div>
  );
}
