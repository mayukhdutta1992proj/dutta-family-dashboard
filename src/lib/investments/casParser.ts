// src/lib/investments/casParser.ts
// ─────────────────────────────────────────────────────────────────────────────
// Parses a CAS (Consolidated Account Statement) into tax lots.
//
// PURE — text in, structured lots out. No I/O, no PDF handling, no network.
// Directly unit-testable, same discipline as goals.ts.
//
// ── Why this matters ─────────────────────────────────────────────────────
// A CAS is the ONLY source of acquisition dates. Without them, capital-gains
// tax, FIFO ordering and ELSS per-installment lock-in cannot be computed for
// any holding — currently 21 of 21. INDmoney has no dates, the Groww export
// has no dates, and no API supplies them.
//
// ── 🔐 PII: an ALLOWLIST, never a blocklist ──────────────────────────────
// A CAS contains name, PAN, full address, email, mobile, nominee names and
// client/BO ids. NONE of that is extracted. This parser reads only:
//   folio number · ISIN · scheme name · date · units · NAV · amount
// The allowlist is the point: a blocklist silently leaks whatever a future
// statement format adds. Nothing else in the document is even looked at.
//
// ── The parsing traps, all observed in real files ────────────────────────
//   1. 🔴 NUMBERS CONCATENATE WITH NO DELIMITER. A real row reads
//      `2,000.0027.8071.942`. The naive split gives NAV 27.807 / units 1.942 —
//      plausible and WRONG; the truth is NAV 27.80 / units 71.942. Decimal
//      places vary by fund, so precision-based splitting cannot work. The only
//      reliable arbiter is arithmetic: amount ÷ nav must equal units.
//   2. Text extraction mangles characters — GROVTH, NIFTX, INDEW, FLEWI.
//   3. Folios carry sub-codes (`10202934/33`) that must be stripped.
//   4. Opening + Σ(transactions) = Closing is stated in the file itself, and
//      is used here as a CHECKSUM. A block that fails it is REFUSED rather
//      than partially imported — a wrong lot table produces confidently wrong
//      tax figures, which is worse than no lot table.
// ─────────────────────────────────────────────────────────────────────────────

export interface CasLot {
  /** ISO date (YYYY-MM-DD). */
  acquiredOn: string;
  /** Positive for a purchase, negative for a redemption. */
  units: number;
  navAtPurchase: number;
  amountInr: number;
}

export interface CasSchemeBlock {
  folioNo: string | null;
  isin: string;
  schemeName: string;
  openingBalance: number | null;
  closingBalance: number | null;
  lots: CasLot[];
  /** Sum of lot units. Compared against closing − opening. */
  netUnits: number;
  /** Did opening + Σunits reconcile to closing? */
  reconciles: boolean;
  /** Present when the block was refused. */
  problem: string | null;
}

export interface CasParseResult {
  blocks: CasSchemeBlock[];
  /** Blocks that reconciled and are safe to import. */
  usable: CasSchemeBlock[];
  /** Blocks refused, with the reason. */
  refused: CasSchemeBlock[];
  /** Earliest and latest transaction date seen, for the since-inception check. */
  dateRange: { from: string; to: string } | null;
  totalLots: number;
}

/** Units may disagree with amount ÷ nav by this much and still be the same row. */
const UNITS_TOLERANCE_PCT = 0.5;

/** Opening + Σunits must land this close to the stated closing balance. */
const BALANCE_TOLERANCE_UNITS = 0.01;

/** SGBs use IN0, so this is NOT `INE|INF`. See holdings.ts ISIN_PATTERN. */
const ISIN_RE = /\bIN[EF0-9][0-9A-Z]{9}\b/;

/** Common OCR/extraction corruptions, observed in real CAS text. */
const TEXT_REPAIRS: [RegExp, string][] = [
  [/GROVTH/gi, 'GROWTH'],
  [/NIFTX/gi, 'NIFTY'],
  [/INDEW/gi, 'INDEX'],
  [/FLEWI/gi, 'FLEXI'],
  [/\bDIR PL\b/gi, 'DIRECT PLAN'],
];

export function repairSchemeName(raw: string): string {
  let out = raw;
  for (const [re, to] of TEXT_REPAIRS) out = out.replace(re, to);
  // Trailing separators are left behind when the header is split on "ISIN".
  return out
    // Registrar product codes prefix the name: "PP001ZG-Parag Parikh...",
    // "166HYDGG-quant...", "B02G-Aditya Birla...". Up to 10 chars, since the
    // earlier 6-char limit left the two longest ones in place.
    .replace(/^[A-Z0-9]{2,10}-(?=[A-Za-z])/, '')
    .replace(/\s+/g, ' ')
    .replace(/[\s/\-,:]+$/, '')
    .trim();
}

/** `10202934/33` → `10202934`. Mirrors holdings.normaliseFolio. */
export function stripFolioSuffix(folio: string): string {
  return folio.split('/')[0].trim();
}

/** `06-07-2026` → `2026-07-06`. Returns null for anything else. */
export function toIsoDate(ddmmyyyy: string): string | null {
  const m = ddmmyyyy.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (!m) return null;
  const [, d, mo, y] = m;
  const day = Number(d);
  const month = Number(mo);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${y}-${mo}-${d}`;
}

/**
 * Splits a run of concatenated numbers into (amount, nav, units).
 *
 * 🔴 THE CORE TRAP. `2,000.0027.8071.942` has no delimiters, and decimal
 * precision varies by fund, so there is no positional rule that works. Every
 * plausible split is enumerated and the one satisfying `amount ÷ nav ≈ units`
 * is accepted. If none does, the row is REJECTED — never guessed.
 */
export function splitConcatenatedNumbers(
  raw: string,
): { amount: number; nav: number; units: number } | null {
  const digits = raw.replace(/,/g, '');

  // Already delimited — the easy and most common case.
  const plain = digits.trim().split(/\s+/).filter(Boolean).map(Number);
  if (plain.length >= 3 && plain.every((n) => Number.isFinite(n))) {
    const [amount, nav, , units] = plain.length >= 4 ? plain : [plain[0], plain[1], plain[1], plain[2]];
    if (nav > 0 && Math.abs(amount / nav - units) / Math.max(units, 1e-9) * 100 <= UNITS_TOLERANCE_PCT) {
      return { amount, nav, units };
    }
  }

  // Fused. Walk every boundary pair and let the arithmetic choose.
  const s = digits.replace(/\s+/g, '');
  const dots = [...s.matchAll(/\./g)].map((m) => m.index!);
  if (dots.length < 3) return null;

  for (let i = 0; i < dots.length - 2; i++) {
    for (let j = i + 1; j < dots.length - 1; j++) {
      // A number ends some digits after its decimal point; try each length.
      for (let da = 1; da <= 4; da++) {
        const endA = dots[i] + 1 + da;
        for (let db = 1; db <= 4; db++) {
          const endB = dots[j] + 1 + db;
          if (endA >= endB || endB >= s.length) continue;
          const amount = Number(s.slice(0, endA));
          const nav = Number(s.slice(endA, endB));
          const units = Number(s.slice(endB));
          if (!Number.isFinite(amount) || !Number.isFinite(nav) || !Number.isFinite(units)) continue;
          if (amount <= 0 || nav <= 0 || units <= 0) continue;
          const implied = amount / nav;
          if ((Math.abs(implied - units) / units) * 100 <= UNITS_TOLERANCE_PCT) {
            return { amount, nav, units };
          }
        }
      }
    }
  }
  return null;
}

const REDEMPTION_RE = /redemption|redeem|switch[- ]?out|sell/i;

/**
 * Parses the full extracted text of a CAS.
 *
 * Deliberately tolerant about layout and strict about arithmetic: statement
 * formats differ across RTAs, but `amount ÷ nav = units` and
 * `opening + Σunits = closing` hold everywhere.
 */
export function parseCasText(text: string): CasParseResult {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const blocks: CasSchemeBlock[] = [];
  let current: CasSchemeBlock | null = null;

  const finish = () => {
    if (!current) return;
    current.netUnits = current.lots.reduce((s, l) => s + l.units, 0);

    if (current.lots.length === 0) {
      current.problem = 'No transactions could be read for this scheme.';
      current.reconciles = false;
    } else if (current.openingBalance !== null && current.closingBalance !== null) {
      const expected = current.openingBalance + current.netUnits;
      const drift = Math.abs(expected - current.closingBalance);
      current.reconciles = drift <= BALANCE_TOLERANCE_UNITS;
      if (!current.reconciles) {
        current.problem =
          `Opening ${current.openingBalance} + ${current.netUnits.toFixed(3)} transacted = ` +
          `${expected.toFixed(3)}, but the statement closes at ${current.closingBalance}. ` +
          `${drift.toFixed(3)} units unaccounted, so these lots were not imported.`;
      }
    } else {
      // No stated balances to check against. Import is still refused: an
      // unverifiable lot table is exactly what produces confidently wrong tax.
      current.reconciles = false;
      current.problem = 'No opening/closing balance in the statement to verify the transactions against.';
    }
    blocks.push(current);
    current = null;
  };

  for (const line of lines) {
    const isinMatch = line.match(ISIN_RE);

    // A scheme header carries the ISIN. Start a new block.
    if (isinMatch) {
      finish();
      const folioMatch = line.match(/folio\s*(?:no\.?|number)?\s*[:\-]?\s*([0-9][0-9/\- ]*)/i);
      const namePart = line.split(/ISIN/i)[0].replace(/^\s*[\w]+\s*-\s*/, '');
      current = {
        folioNo: folioMatch ? stripFolioSuffix(folioMatch[1]) : null,
        isin: isinMatch[0].toUpperCase(),
        schemeName: repairSchemeName(namePart),
        openingBalance: null,
        closingBalance: null,
        lots: [],
        netUnits: 0,
        reconciles: false,
        problem: null,
      };
      continue;
    }

    if (!current) {
      // A folio can be stated on its own line just before the scheme header.
      continue;
    }

    const opening = line.match(/opening\s+balance\D*([\d,]+\.?\d*)/i);
    if (opening) {
      current.openingBalance = Number(opening[1].replace(/,/g, ''));
      continue;
    }
    const closing = line.match(/closing\s+balance\D*([\d,]+\.?\d*)/i);
    if (closing) {
      current.closingBalance = Number(closing[1].replace(/,/g, ''));
      continue;
    }
    if (current.folioNo === null) {
      const folioLine = line.match(/folio\s*(?:no\.?|number)?\s*[:\-]?\s*([0-9][0-9/\- ]*)/i);
      if (folioLine) {
        current.folioNo = stripFolioSuffix(folioLine[1]);
        continue;
      }
    }

    // A transaction line starts with dd-mm-yyyy.
    const dateMatch = line.match(/^(\d{2}-\d{2}-\d{4})\s+(.*)$/);
    if (!dateMatch) continue;

    const iso = toIsoDate(dateMatch[1]);
    if (!iso) continue;

    const rest = dateMatch[2];

    // The numeric tail is collected from the END, not from the first digit.
    // Scanning forwards broke on "SIP Purchase - Instalment 9/362": the `9`
    // reads as the start of the numbers and drags the instalment counter into
    // the amount. Anything containing a slash or a letter stays description —
    // which also keeps reference numbers out of the arithmetic.
    const tokens = rest.split(/\s+/).filter(Boolean);
    let cut = tokens.length;
    while (cut > 0 && /^[\d,.()-]+$/.test(tokens[cut - 1])) cut -= 1;

    const description = tokens.slice(0, cut).join(' ');
    const numeric = tokens.slice(cut).join(' ');
    if (!numeric) continue;

    const parsed = splitConcatenatedNumbers(numeric);
    if (!parsed) continue;

    const isRedemption = REDEMPTION_RE.test(description) || /^\(/.test(numeric);
    current.lots.push({
      acquiredOn: iso,
      units: isRedemption ? -Math.abs(parsed.units) : Math.abs(parsed.units),
      navAtPurchase: parsed.nav,
      amountInr: isRedemption ? -Math.abs(parsed.amount) : Math.abs(parsed.amount),
    });
  }
  finish();

  const usable = blocks.filter((b) => b.reconciles);
  const refused = blocks.filter((b) => !b.reconciles);

  const allDates = blocks.flatMap((b) => b.lots.map((l) => l.acquiredOn)).sort();
  return {
    blocks,
    usable,
    refused,
    dateRange: allDates.length ? { from: allDates[0], to: allDates[allDates.length - 1] } : null,
    totalLots: blocks.reduce((s, b) => s + b.lots.length, 0),
  };
}
