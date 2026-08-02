// src/lib/pdfDateExtractor.ts
// ─────────────────────────────────────────────────────────────────────────────
// Best-effort attempt to find an expiry/renewal date inside an uploaded PDF,
// so the Expiry Date field can be pre-filled (still fully editable by hand).
//
// How it works: extracts the text layer from the first few pages using
// pdf.js, then looks for common expiry-related keywords ("expiry",
// "valid until", "valid till", "renewal date", etc.) followed by something
// that looks like a date, and converts the first match to YYYY-MM-DD.
//
// Limitations (by design, not bugs):
//  - Only works on PDFs with a real text layer — scanned/photographed
//    documents with no embedded text won't match (that needs OCR, which
//    isn't included here).
//  - It's a heuristic, not a guarantee — always shown as editable so the
//    person can correct or fill it in manually.
// ─────────────────────────────────────────────────────────────────────────────

const KEYWORDS = [
  // Specific phrases first — less likely to false-positive-match on
  // unrelated boilerplate text elsewhere in the document.
  'policy end date', 'policy expiry date', 'renewal date', 'expiry date',
  'expiration date', 'valid until', 'valid till', 'valid up to',
  'period of insurance', 'policy period', 'insurance period', 'valid from',
  'policy expiry', 'expires on', 'due date', 'validity',
  // Generic single words last — broader match, checked only if nothing
  // more specific was found first.
  'expiry', 'expires',
];

const MONTH_NAMES: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10,
  nov: 11, november: 11, dec: 12, december: 12,
};

// Matches: 12/03/2027, 12-03-2027, 12 March 2027, March 12, 2027,
// 12 Mar 2027, and 26-Aug-2025 (hyphenated with abbreviated month text —
// the common format in Indian insurance certificates).
const DATE_PATTERNS: RegExp[] = [
  /\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\b/,                          // DD/MM/YYYY or DD-MM-YYYY (numeric month)
  /\b(\d{1,2})[\s\-]([A-Za-z]{3,9})[\s\-](\d{4})\b/,                    // DD-Month-YYYY or DD Month YYYY (text month, hyphen OR space)
  /\b([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})\b/,                        // Month DD, YYYY
];

function toISODate(day: number, month: number, year: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

function parseDateMatch(match: RegExpMatchArray, patternIndex: number): string | null {
  if (patternIndex === 0) {
    const [, d, m, y] = match;
    return toISODate(parseInt(d), parseInt(m), parseInt(y));
  }
  if (patternIndex === 1) {
    const [, d, monthName, y] = match;
    const m = MONTH_NAMES[monthName.toLowerCase()];
    if (!m) return null;
    return toISODate(parseInt(d), m, parseInt(y));
  }
  if (patternIndex === 2) {
    const [, monthName, d, y] = match;
    const m = MONTH_NAMES[monthName.toLowerCase()];
    if (!m) return null;
    return toISODate(parseInt(d), m, parseInt(y));
  }
  return null;
}

/**
 * Scans text for a keyword followed by date-like pattern(s), and returns
 * the most likely expiry date as an ISO string.
 *
 * Insurance documents usually state a RANGE ("Period of Insurance:
 * 26-Aug-2025 to 25-Aug-2026") — in that case we want the second date.
 * But PDF text extraction from table layouts doesn't always preserve
 * visual reading order, so a wide "just take the last date in the
 * window" search can accidentally grab an unrelated date from a
 * neighbouring table cell. To avoid that, a pair only counts as a range
 * if the two dates are close together (a small gap, consistent with
 * "X to Y" or "X - Y") — not just anywhere in a wider window.
 */
function findExpiryDateInText(text: string): string | null {
  const lower = text.toLowerCase();
  const SEARCH_WINDOW = 60; // chars after the keyword to look for the first date
  const RANGE_GAP = 15;     // max gap between two dates to count as one "X to Y" range

  for (const keyword of KEYWORDS) {
    let searchFrom = 0;
    while (true) {
      const idx = lower.indexOf(keyword, searchFrom);
      if (idx === -1) break;

      const windowText = text.slice(idx, idx + keyword.length + SEARCH_WINDOW);

      const matches: { start: number; end: number; iso: string }[] = [];
      for (let p = 0; p < DATE_PATTERNS.length; p++) {
        const re = new RegExp(DATE_PATTERNS[p].source, 'g');
        let m: RegExpExecArray | null;
        while ((m = re.exec(windowText)) !== null) {
          const iso = parseDateMatch(m, p);
          if (iso) matches.push({ start: m.index, end: m.index + m[0].length, iso });
        }
      }

      if (matches.length > 0) {
        matches.sort((a, b) => a.start - b.start);
        // A close-together second date = "X to Y" range → use the end date.
        // Anything further away is likely an unrelated date from a
        // neighbouring table cell, so it's ignored.
        const isRangePair = matches.length >= 2 && (matches[1].start - matches[0].end) <= RANGE_GAP;
        const chosen = isRangePair ? matches[1] : matches[0];
        console.log(
          `[guessExpiryDateFromPdf] Matched keyword "${keyword}" → candidates:`,
          matches.map((m) => m.iso),
          `→ chose: ${chosen.iso}${isRangePair ? ' (end of range)' : ' (single date)'}`
        );
        return chosen.iso;
      }
      searchFrom = idx + keyword.length;
    }
  }
  return null;
}

/**
 * Extracts text from the first few pages of a PDF File object and attempts
 * to guess an expiry date. Returns null if pdf.js isn't available, the file
 * has no text layer, or no date-like pattern is found near a keyword.
 */
export async function guessExpiryDateFromPdf(file: File): Promise<string | null> {
  if (file.type !== 'application/pdf') return null;

  try {
    const pdfjsLib = await import('pdfjs-dist');
    // Served from our own app (public/pdf.worker.min.mjs) rather than a
    // remote CDN — consistent with the offline document viewer, and
    // avoids depending on a third-party CDN being reachable at all. The
    // ?v= query string busts the route's immutable Cache-Control header
    // on a pdfjs-dist version bump — without it, a browser that already
    // cached the old worker would keep serving it forever and hard-fail
    // with an API/worker version mismatch (see src/lib/offlineCache.ts).
    pdfjsLib.GlobalWorkerOptions.workerSrc = `/pdf.worker.min.mjs?v=${pdfjsLib.version}`;

    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;

    const pagesToScan = Math.min(pdf.numPages, 4); // usually enough for a summary/first page
    let fullText = '';

    for (let i = 1; i <= pagesToScan; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      fullText += content.items.map((item: any) => item.str).join(' ') + '\n';
    }

    return findExpiryDateInText(fullText);
  } catch (err) {
    console.warn('[guessExpiryDateFromPdf] Could not scan PDF:', err);
    return null;
  }
}
