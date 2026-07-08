// src/lib/imageToPdf.ts
// Converts an image File into a single-page PDF File, entirely client-side
// (jsPDF) — no server round-trip needed for the conversion itself.

import { jsPDF } from 'jspdf';

function loadImage(file: File): Promise<{ dataUrl: string; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve({ dataUrl: reader.result as string, width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = reject;
      img.src = reader.result as string;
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
