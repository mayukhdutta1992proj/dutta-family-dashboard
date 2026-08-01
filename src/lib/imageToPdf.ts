// src/lib/imageToPdf.ts
// Converts an image File into a single-page PDF File, entirely client-side
// (jsPDF) — no server round-trip needed for the conversion itself.

import { jsPDF } from 'jspdf';

function loadImage(file: File): Promise<{ dataUrl: string; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async () => {
      const img = new Image();
      img.src = reader.result as string;
      try {
        // decode() is a stronger guarantee than the onload event alone —
        // onload can fire before the image is fully decoded and safe to
        // use in some browsers/cases, which is what "The deferred DOM
        // Node could not be resolved to a valid node" points to: jsPDF
        // (v4's stricter image handling, added for its own DoS fixes)
        // being handed an image that looks loaded but isn't fully ready.
        await img.decode();
        resolve({ dataUrl: reader.result as string, width: img.naturalWidth, height: img.naturalHeight });
      } catch (err) {
        reject(err);
      }
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export async function convertImageToPdf(file: File): Promise<File> {
  const { dataUrl, width, height } = await loadImage(file);

  // Page sized to match the image's own aspect ratio (in points, 72/inch),
  // capped to a reasonable max so a huge photo doesn't produce a giant page.
  const MAX_DIMENSION_PT = 1600;
  const scale = Math.min(1, MAX_DIMENSION_PT / Math.max(width, height));
  const pageWidth = width * scale;
  const pageHeight = height * scale;

  const pdf = new jsPDF({
    orientation: pageWidth > pageHeight ? 'landscape' : 'portrait',
    unit: 'pt',
    format: [pageWidth, pageHeight],
  });

  const format = file.type === 'image/png' ? 'PNG' : 'JPEG';
  pdf.addImage(dataUrl, format, 0, 0, pageWidth, pageHeight);

  const blob = pdf.output('blob');
  const pdfName = file.name.replace(/\.[^/.]+$/, '') + '.pdf';
  return new File([blob], pdfName, { type: 'application/pdf' });
}

// Merges multiple images into ONE multi-page PDF — one page per image, in
// the order given, each page sized to that image's own aspect ratio (so
// mixing a portrait photo and a landscape scan both look correct, rather
// than forcing everything onto one fixed page size).
export const MAX_MERGE_IMAGES = 20; // keeps client-side memory/perf reasonable

export async function mergeImagesToPdf(files: File[], outputName: string): Promise<File> {
  if (files.length === 0) throw new Error('No images to merge.');
  if (files.length > MAX_MERGE_IMAGES) {
    throw new Error(`Too many images to merge at once (max ${MAX_MERGE_IMAGES}).`);
  }

  const MAX_DIMENSION_PT = 1600;
  let pdf: InstanceType<typeof jsPDF> | null = null;

  for (let i = 0; i < files.length; i++) {
    const { dataUrl, width, height } = await loadImage(files[i]);
    const scale = Math.min(1, MAX_DIMENSION_PT / Math.max(width, height));
    const pageWidth = width * scale;
    const pageHeight = height * scale;
    const orientation = pageWidth > pageHeight ? 'landscape' : 'portrait';
    const format = files[i].type === 'image/png' ? 'PNG' : 'JPEG';

    if (!pdf) {
      pdf = new jsPDF({ orientation, unit: 'pt', format: [pageWidth, pageHeight] });
    } else {
      pdf.addPage([pageWidth, pageHeight], orientation);
    }
    pdf.addImage(dataUrl, format, 0, 0, pageWidth, pageHeight);
  }

  const blob = pdf!.output('blob');
  const pdfName = (outputName || 'merged').replace(/\.[^/.]+$/, '') + '.pdf';
  return new File([blob], pdfName, { type: 'application/pdf' });
}
