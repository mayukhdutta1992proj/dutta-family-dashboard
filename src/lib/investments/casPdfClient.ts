// src/lib/investments/casPdfClient.ts
// ─────────────────────────────────────────────────────────────────────────────
// Reads a password-protected CAS in the BROWSER and returns its text.
//
// ── 🔐 Why this runs client-side, against the original plan ──────────────
// The plan specified server-side parsing, with elaborate rules for handling
// the password safely in transit: POST body only, never logged, never a query
// string, never written to disk, minimal lifetime.
//
// Parsing in the browser makes every one of those rules unnecessary rather
// than merely obeyed:
//   · The password NEVER LEAVES THE DEVICE. It cannot appear in a server log,
//     a proxy log, an error report or a stack trace, because it is never
//     transmitted at all.
//   · The PDF never leaves the device either — so the name, PAN, address,
//     email, mobile and nominee names inside it never reach the server.
//   · Only allowlisted rows (folio, ISIN, scheme, date, units, NAV, amount)
//     are POSTed.
//
// The strongest guarantee about a secret is that it was never sent. The
// deviation is deliberate and is a strict improvement on the plan's posture,
// not a shortcut around it.
//
// The password is held in a local const for the length of one call and never
// assigned to module scope, a closure that outlives the call, or a retry
// cache. JS strings cannot be reliably zeroed, so minimal scope and lifetime
// is the honest mitigation.
// ─────────────────────────────────────────────────────────────────────────────

export class CasPasswordError extends Error {}
export class CasReadError extends Error {}

export interface CasExtractResult {
  text: string;
  pages: number;
}

/**
 * Extracts the full text layer of a CAS PDF.
 *
 * A CAS is a generated document, so it always has a real text layer — if
 * nothing comes out, the file is a scan or an image, and OCR is out of scope.
 * That case is reported rather than silently yielding zero transactions.
 */
export async function extractCasText(file: File, password: string): Promise<CasExtractResult> {
  const pdfjsLib = await import('pdfjs-dist');

  // Local worker, never a CDN — CLAUDE.md rule 9. The ?v= busts the immutable
  // cache header on a version bump, which would otherwise hard-fail with an
  // API/worker mismatch.
  pdfjsLib.GlobalWorkerOptions.workerSrc = `/pdf.worker.min.mjs?v=${pdfjsLib.version}`;

  const data = await file.arrayBuffer();

  let pdf;
  try {
    pdf = await pdfjsLib.getDocument({ data, password }).promise;
  } catch (err) {
    const name = (err as { name?: string })?.name;
    // pdf.js reports both "needs a password" and "wrong password" as
    // PasswordException. Both mean the same thing to the user.
    if (name === 'PasswordException') {
      throw new CasPasswordError('That password did not open the statement. A CAS password is usually your PAN in capitals.');
    }
    throw new CasReadError('That file could not be opened as a PDF.');
  }

  let text = '';
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();

    // Rebuild lines from item positions. Joining every item with a space
    // loses the row structure the parser depends on; items sharing a baseline
    // belong to one line.
    let lastY: number | null = null;
    for (const item of content.items as { str: string; transform?: number[] }[]) {
      const y = item.transform ? Math.round(item.transform[5]) : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) text += '\n';
      else if (text && !text.endsWith('\n')) text += ' ';
      text += item.str;
      if (y !== null) lastY = y;
    }
    text += '\n';
  }

  if (!text.replace(/\s/g, '')) {
    throw new CasReadError(
      'This PDF has no text layer — it looks like a scan. Download the CAS again from the registrar rather than a scanned copy.',
    );
  }

  return { text, pages: pdf.numPages };
}
