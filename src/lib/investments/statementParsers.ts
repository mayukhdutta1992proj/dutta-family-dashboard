// src/lib/investments/statementParsers.ts
// ─────────────────────────────────────────────────────────────────────────────
// Parsers for the OTHER two statement formats, beside the CAS.
//
// PURE — text/rows in, blocks out. No I/O. Same discipline as casParser.ts.
//
// ── Three formats, three very different shapes ───────────────────────────
//
//   CAS (casParser.ts)   dd-mm-yyyy · description BEFORE numbers · has
//                        opening/closing balances to reconcile against
//
//   ELSS One View (CAMS) dd-MMM-yyyy · numbers BEFORE description · ISIN can
//                        be split across a line break · NO balances
//
//   Groww order history  .xlsx · "12 Aug 2026" · no folio, no ISIN at all
//
// Assuming one layout would have silently produced zero rows from two of
// them — which is exactly how "INDmoney returned no mutual-fund holdings"
// happened (§39). Each format is read on its own terms.
//
// ── 🔴 NEITHER MAY SET UNIT COUNTS ───────────────────────────────────────
// The ELSS statement is purchases-only, by its own description. Groww's sheet
// DOES record redemptions — it writes them as `REDEEM`, not `REDEMPTION`, and
// a filter that misses that makes a complete history look partial (Quant Large
// & Mid Cap: 202.64 bought, 202.64 redeemed, netting to the 0 actually held).
//
// But both can still miss transactions made ELSEWHERE: three of this
// portfolio's schemes hold more units than Groww ever recorded. So these
// formats contribute LOTS only; units keep coming from INDmoney, and
// holdings.computeFlags() raises `incomplete_lot_history` whenever the lots
// don't sum to the held units — which excludes that scheme from tax rather
// than computing it wrongly. Only a CAS, which states closing balances, may
// set units.
// ─────────────────────────────────────────────────────────────────────────────

import { CasLot, CasSchemeBlock, repairSchemeName, stripFolioSuffix } from './casParser';

export type StatementFormat = 'cas' | 'elss' | 'groww_orders' | 'hdfc_demat' | 'cdsl_demat' | 'unknown';

/**
 * Identifies a statement from its own content, never from the filename —
 * a renamed file must not be parsed as something it isn't.
 */
export function detectStatementFormat(opts: { text?: string; fileName?: string }): StatementFormat {
  const name = (opts.fileName ?? '').toLowerCase();
  // A spreadsheet's format is decided by detectSpreadsheetFormat() on its
  // ROWS. Returning 'groww_orders' for any .xlsx sent HDFC's holding
  // statement to the transaction parser, which found nothing.
  if (name.endsWith('.xlsx') || name.endsWith('.xls') || name.endsWith('.csv')) return 'unknown';

  const t = opts.text ?? '';
  if (/ELSS\s+One\s+View\s+Statement/i.test(t)) return 'elss';
  if (/consolidated\s+account\s+statement|opening\s+unit\s+balance|closing\s+unit\s+balance/i.test(t)) return 'cas';
  if (/opening\s+balance/i.test(t) && /closing\s+balance/i.test(t)) return 'cas';
  // An ELSS statement without its title still has the ISIN-per-scheme shape.
  if (/ISIN\s*:/i.test(t) && /Folio\s*No/i.test(t)) return 'elss';
  return 'unknown';
}

/**
 * Which spreadsheet is this? Decided on the COLUMN HEADERS, never the name.
 *
 * Both files are `.xlsx` from different brokers and have nothing in common:
 *   Groww  → Scheme Name | Transaction Type | Units | NAV | Amount | Date
 *   HDFC   → Name | ISIN | Asset Class | Sector | Qty | … buying cost …
 * One is a transaction history, the other a holdings snapshot.
 */
export function detectSpreadsheetFormat(rows: string[][]): StatementFormat {
  // Cells are compared individually and with NO REGEX at all: word-boundary
  // escapes written through this repo's tooling have three times reached disk
  // as literal backspace bytes, and a broken pattern fails SILENTLY — it just
  // matches nothing, which is how this returned 'unknown' for a file it had
  // every reason to recognise. See CLAUDE.md rule 32.
  const cells = rows.slice(0, 40).map((r) => r.map((c) => c.trim().toLowerCase()));
  const has = (row: string[], ...names: string[]) =>
    names.every((n) => row.some((c) => c === n || c.startsWith(n)));

  for (const row of cells) {
    if (has(row, 'scheme name', 'transaction type')) return 'groww_orders';
    if (has(row, 'name', 'isin') && row.some((c) => c === 'qty' || c.startsWith('quantity'))) {
      return 'hdfc_demat';
    }
    if (has(row, 'symbol', 'ltp') || row.some((c) => c.startsWith('stock val'))) return 'hdfc_demat';
    // CDSL BO Details: ISIN + Balance + Last Closing Price.
    if (has(row, 'isin', 'balance') && row.some((c) => c.startsWith('last closing'))) return 'cdsl_demat';
  }
  return 'unknown';
}

const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

/** `11-Jul-2017` or `12 Aug 2026` → `2017-07-11`. Null if unrecognised. */
export function parseNamedMonthDate(raw: string): string | null {
  const m = raw.trim().match(/^(\d{1,2})[-\s]([A-Za-z]{3})[a-z]*[-\s](\d{4})$/);
  if (!m) return null;
  const mm = MONTHS[m[2].toLowerCase()];
  if (!mm) return null;
  return `${m[3]}-${mm}-${m[1].padStart(2, '0')}`;
}

const REDEMPTION_RE = /redemption|redeem|switch[-\s]?out|sell/i;
const num = (s: string) => Number(s.replace(/,/g, ''));

/**
 * Repairs an ISIN broken across a line wrap.
 *
 * Real extraction from the ELSS statement:
 *     "... - ISIN: INF209\nK01108(Advisor: ARN-111267)"
 * The ISIN is split mid-token, so a plain `IN[EF0-9][0-9A-Z]{9}` match finds
 * nothing and every scheme header is missed.
 */
export function healWrappedIsins(text: string): string {
  return text.replace(
    /ISIN\s*:\s*([A-Z0-9]{2,12})\s*[\r\n]+\s*([A-Z0-9]{1,12})/g,
    (_all, a, b) => `ISIN: ${a}${b}`,
  );
}

/**
 * Parses a CAMS "ELSS One View Statement".
 *
 * Layout differs from a CAS in every respect that matters:
 *   `11-Jul-2017   2,000.00   27.80 71.942 Purchase-SIP - Instalment 2/362`
 *    date          amount     nav   units  description
 *
 * Numbers come BEFORE the description here, the reverse of a CAS — so the
 * numeric run is taken from the front, after the date, not from the end.
 */
export function parseElssText(text: string): CasSchemeBlock[] {
  const lines = healWrappedIsins(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const blocks: CasSchemeBlock[] = [];
  let current: CasSchemeBlock | null = null;

  const push = () => {
    if (!current) return;
    current.netUnits = current.lots.reduce((s, l) => s + l.units, 0);
    // No balances exist in this document, so there is nothing to reconcile
    // against. Lots are still usable — they just cannot claim to be complete,
    // which holdings.computeFlags() records as `incomplete_lot_history`.
    current.reconciles = current.lots.length > 0;
    current.problem = current.lots.length === 0 ? 'No transactions read for this scheme.' : null;
    blocks.push(current);
    current = null;
  };

  for (const line of lines) {
    const isin = line.match(/ISIN\s*:\s*(IN[EF0-9][0-9A-Z]{9})/i);
    if (isin) {
      push();
      current = {
        folioNo: null,
        isin: isin[1].toUpperCase(),
        // Everything before the ISIN marker is the scheme name; the leading
        // "B02G-" style product code is dropped.
        schemeName: repairSchemeName(line.split(/-?\s*ISIN\s*:/i)[0].replace(/^[A-Z0-9]{2,6}-/, '')),
        openingBalance: null,
        closingBalance: null,
        lots: [],
        netUnits: 0,
        reconciles: false,
        problem: null,
      };
      continue;
    }
    if (!current) continue;

    const folio = line.match(/folio\s*no\.?\s*:?\s*([0-9][0-9/\- ]*)/i);
    if (folio) {
      current.folioNo = stripFolioSuffix(folio[1]);
      continue;
    }

    // date, amount, nav, units, then free text
    const tx = line.match(
      /^(\d{1,2}-[A-Za-z]{3}-\d{4})\s+([\d,]+\.?\d*)\s+([\d,]+\.?\d*)\s+([\d,]+\.?\d*)\s*(.*)$/,
    );
    if (!tx) continue;

    const iso = parseNamedMonthDate(tx[1]);
    if (!iso) continue;
    const amount = num(tx[2]);
    const nav = num(tx[3]);
    const units = num(tx[4]);
    if (!Number.isFinite(amount) || !Number.isFinite(nav) || !Number.isFinite(units) || nav <= 0) continue;

    // Same arithmetic proof the CAS parser uses: amount ÷ nav must equal
    // units, or the columns were misread.
    if (Math.abs(amount / nav - units) / Math.max(units, 1e-9) > 0.005) continue;

    const isRedemption = REDEMPTION_RE.test(tx[5]);
    current.lots.push({
      acquiredOn: iso,
      units: isRedemption ? -units : units,
      navAtPurchase: nav,
      amountInr: isRedemption ? -amount : amount,
    });
  }
  push();
  return blocks;
}

export interface GrowwOrderRow {
  schemeName: string;
  transactionType: string;
  units: number;
  nav: number;
  amount: number;
  date: string;
}

/**
 * Turns Groww's order-history sheet into per-scheme lot blocks.
 *
 * 🔐 The sheet's header block carries name, mobile number and PAN. Only rows
 * matching the transaction shape are read; the identity block is never
 * touched, in keeping with casParser's allowlist rule.
 *
 * No folio and no ISIN exist in this file, so `isin` is left empty and the
 * caller must resolve the scheme by name — against the user's OWN holdings,
 * a set of ~15, rather than AMFI's 13,000.
 */
export function parseGrowwOrders(rows: string[][]): CasSchemeBlock[] {
  const byScheme = new Map<string, CasLot[]>();

  for (const r of rows) {
    if (r.length < 6) continue;
    const [scheme, type, unitsRaw, navRaw, amountRaw, dateRaw] = r;
    if (!scheme || !type) continue;
    if (!/^(purchase|sip|redemption|redeem|switch)/i.test(type.trim())) continue;

    const iso = parseNamedMonthDate(dateRaw);
    if (!iso) continue;

    const units = num(unitsRaw);
    const nav = num(navRaw);
    const amount = num(amountRaw);
    if (!Number.isFinite(units) || !Number.isFinite(nav) || !Number.isFinite(amount)) continue;
    if (units <= 0 || nav <= 0) continue;

    const isRedemption = REDEMPTION_RE.test(type);
    const list = byScheme.get(scheme.trim()) ?? [];
    list.push({
      acquiredOn: iso,
      units: isRedemption ? -units : units,
      navAtPurchase: nav,
      amountInr: isRedemption ? -amount : amount,
    });
    byScheme.set(scheme.trim(), list);
  }

  return [...byScheme.entries()].map(([schemeName, lots]) => ({
    folioNo: null,
    isin: '', // resolved by the caller against the existing ledger
    schemeName: repairSchemeName(schemeName),
    openingBalance: null,
    closingBalance: null,
    lots: lots.sort((a, b) => a.acquiredOn.localeCompare(b.acquiredOn)),
    netUnits: lots.reduce((s, l) => s + l.units, 0),
    reconciles: lots.length > 0,
    problem: lots.length === 0 ? 'No transactions read for this scheme.' : null,
  }));
}

// ── Name → ISIN, against the user's own holdings ─────────────────────────

const NOISE = new Set(['fund', 'direct', 'plan', 'growth', 'option', 'scheme', 'regular', 'the', 'of', 'and']);
const toks = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(/\s+/).filter((w) => w && !NOISE.has(w));

/**
 * Matches a statement's scheme name against the ledger's.
 *
 * Deliberately matched against the LEDGER, not AMFI: the candidate set is the
 * ~15 funds actually held, so a confident match is meaningful. Name-matching
 * into AMFI's 13,000 schemes was measurably unsafe (§37.3) and needed a NAV
 * proof; here the small closed set does that work instead. Anything below the
 * threshold is refused rather than guessed.
 */
export function matchSchemeToLedger(
  schemeName: string,
  ledger: { isin: string; schemeName: string }[],
  minScore = 0.6,
): { isin: string; matchedName: string; score: number } | null {
  const want = toks(schemeName);
  if (want.length === 0) return null;

  let best: { isin: string; matchedName: string; score: number } | null = null;
  for (const h of ledger) {
    if (!h.isin || h.isin.startsWith('US:')) continue;
    const have = new Set(toks(h.schemeName));
    let hits = 0;
    for (const w of want) if (have.has(w)) hits += 1;
    const score = hits / want.length;
    if (!best || score > best.score) best = { isin: h.isin, matchedName: h.schemeName, score };
  }
  return best && best.score >= minScore ? best : null;
}

// ── HDFC demat holdings ──────────────────────────────────────────────────
//
// These are SNAPSHOTS, not transaction histories: they state what is held
// today, with no dates. So they set units, cost basis and price — and never
// produce lots. Tax and lock-in still need a CAS.
//
// Two exports of the same account, and NEITHER is complete:
//
//   Portfolio Holding Statement (.xlsx)  16 equities WITH ISIN, cost basis and
//                                        a short/long-term quantity split.
//                                        Does NOT include the SGB.
//   Invest Right Demat Portfolio (.csv)  17 rows INCLUDING the ₹3.14L SGB, but
//                                        no ISIN and no cost basis.
//
// So the xlsx is preferred for equities and the CSV is what carries the gold.
// Uploading both is the intended use.
//
// 🔐 The xlsx header block holds Customer Name, Trading ID and PAN. Parsing
// starts only at the column-header row, so the identity block is never read —
// the same allowlist rule casParser follows.

export interface DematHolding {
  /** Real ISIN where the file gives one; otherwise a synthetic `DEMAT:` key. */
  key: string;
  isin: string | null;
  name: string;
  qty: number;
  /** Total buying cost, when the file states it. */
  costBasis: number | null;
  /** Last traded / previous closing price. Value stays derived as qty × price. */
  price: number | null;
  /** The broker's own short/long-term split, where given. Not yet used for tax. */
  shortTermQty?: number | null;
  longTermQty?: number | null;
}

/** A stable key for a row with no ISIN. Deliberately readable, not a hash. */
function syntheticDematKey(name: string): string {
  return (
    'DEMAT:' +
    name.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  );
}

const cleanNum = (s: string): number | null => {
  const n = Number(String(s).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
};

/**
 * HDFC "Portfolio Holding Statement" (.xlsx).
 *
 * Finds the column-header row by looking for Name + ISIN rather than assuming
 * a fixed offset — the identity block above it varies in length, and a fixed
 * skip would either read PII or drop holdings.
 */
export function parseHdfcDematXlsx(rows: string[][]): DematHolding[] {
  const headerIdx = rows.findIndex(
    (r) => r.some((c) => /^name$/i.test(c.trim())) && r.some((c) => /^isin$/i.test(c.trim())),
  );
  if (headerIdx < 0) return [];

  const header = rows[headerIdx].map((c) => c.trim().toLowerCase());
  const col = (...names: string[]) =>
    header.findIndex((h) => names.some((n) => h.startsWith(n)));

  const iName = col('name');
  const iIsin = col('isin');
  const iQty = col('qty', 'quantity');
  const iCost = col('total buying cost');
  const iPrice = col('previous closing');
  const iSt = col('short term qty');
  const iLt = col('long term qty');

  const out: DematHolding[] = [];
  for (const r of rows.slice(headerIdx + 1)) {
    const name = (r[iName] ?? '').trim();
    const isinRaw = (r[iIsin] ?? '').trim().toUpperCase();
    const qty = iQty >= 0 ? cleanNum(r[iQty] ?? '') : null;
    if (!name || qty === null || qty <= 0) continue;

    const isin = /^IN[EF0-9][0-9A-Z]{9}$/.test(isinRaw) ? isinRaw : null;
    out.push({
      key: isin ?? syntheticDematKey(name),
      isin,
      name,
      qty,
      costBasis: iCost >= 0 ? cleanNum(r[iCost] ?? '') : null,
      price: iPrice >= 0 ? cleanNum(r[iPrice] ?? '') : null,
      shortTermQty: iSt >= 0 ? cleanNum(r[iSt] ?? '') : null,
      longTermQty: iLt >= 0 ? cleanNum(r[iLt] ?? '') : null,
    });
  }
  return out;
}

/** Splits one CSV line, honouring quoted fields that contain commas. */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i++; }
      else quoted = !quoted;
    } else if (c === ',' && !quoted) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

/**
 * HDFC "Invest Right Demat Portfolio" (.csv).
 *
 * Columns: Symbol, LTP, STOCK VAL., FREE QTY, AVAIL QTY. No ISIN and no cost
 * basis — so this is the weaker of the two files, and worth uploading only
 * because it is the one that carries the SGB.
 *
 * The stated STOCK VAL. is used ONLY to cross-check `qty × LTP`; it is never
 * stored, per holdings.ts rule 2.
 */
export function parseHdfcDematCsv(text: string): DematHolding[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];

  // Strip a UTF-8 BOM, which otherwise hides the first column name.
  const header = splitCsvLine(lines[0].replace(/^\uFEFF/, '')).map((h) => h.toLowerCase());
  const iSym = header.findIndex((h) => h.includes('symbol'));
  const iLtp = header.findIndex((h) => h.includes('ltp'));
  const iVal = header.findIndex((h) => h.includes('stock val'));
  const iQty = header.findIndex((h) => h.includes('free qty'));
  if (iSym < 0 || iQty < 0) return [];

  const out: DematHolding[] = [];
  for (const line of lines.slice(1)) {
    const c = splitCsvLine(line);
    const name = (c[iSym] ?? '').trim();
    const qty = cleanNum(c[iQty] ?? '');
    const price = iLtp >= 0 ? cleanNum(c[iLtp] ?? '') : null;
    if (!name || qty === null || qty <= 0) continue;

    // Arithmetic check, same discipline as everywhere else: if qty × LTP does
    // not reproduce the stated value, the columns were misread.
    const stated = iVal >= 0 ? cleanNum(c[iVal] ?? '') : null;
    if (price !== null && stated !== null && stated > 0) {
      const dev = (Math.abs(qty * price - stated) / stated) * 100;
      if (dev > 1) continue;
    }

    out.push({ key: syntheticDematKey(name), isin: null, name, qty, costBasis: null, price });
  }
  return out;
}

/**
 * CDSL "BO Details" demat holdings statement (.csv).
 *
 * A THIRD demat layout, and the best of them for identity: it carries a real
 * ISIN on every row — including the Sovereign Gold Bond's `IN0020200146`,
 * which neither HDFC export supplies. A row keyed on a real ISIN can be
 * reconciled against any future statement; one keyed on a truncated
 * descriptive name cannot.
 *
 *   Sr.No., ISIN, ISIN Name, ISIN Listing, Paid Up Value, Balance, Last Closing Price, Value
 *
 * 🔐 The preamble carries DP ID, Client ID and the holder's name. Parsing
 * starts at the column-header row, so none of it is read — the same allowlist
 * rule as every other parser here.
 *
 * ⚠️ Still a SNAPSHOT: no transaction dates. It settles what is held and what
 * it is worth, never when it was bought.
 *
 * `Paid Up Value` is deliberately NOT read as cost basis. For an equity it is
 * the face value (₹1, ₹2, ₹5) and has nothing to do with what was paid. It
 * happens to equal the issue price for an SGB, but inferring cost from a field
 * that means something different on 16 of 17 rows is exactly the kind of
 * plausible-looking guess this codebase keeps having to undo.
 */
export function parseCdslBoDetails(text: string): DematHolding[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const headerIdx = lines.findIndex((l) => {
    const c = splitCsvLine(l.replace(/^\uFEFF/, '')).map((x) => x.toLowerCase());
    return c.some((x) => x === 'isin') && c.some((x) => x.startsWith('balance'));
  });
  if (headerIdx < 0) return [];

  const header = splitCsvLine(lines[headerIdx].replace(/^\uFEFF/, '')).map((h) => h.trim().toLowerCase());
  const at = (...names: string[]) => header.findIndex((h) => names.some((n) => h === n || h.startsWith(n)));
  const iIsin = at('isin');
  const iName = at('isin name');
  const iQty = at('balance');
  const iPrice = at('last closing price');
  const iValue = at('value');

  const out: DematHolding[] = [];
  for (const line of lines.slice(headerIdx + 1)) {
    const c = splitCsvLine(line);
    const isinRaw = (c[iIsin] ?? '').trim().toUpperCase();
    const name = (c[iName] ?? '').trim();
    const qty = cleanNum(c[iQty] ?? '');
    const price = iPrice >= 0 ? cleanNum(c[iPrice] ?? '') : null;
    if (!name || qty === null || qty <= 0) continue;

    const isin = /^IN[EF0-9][0-9A-Z]{9}$/.test(isinRaw) ? isinRaw : null;

    // Same arithmetic check used everywhere: qty × price must reproduce the
    // stated value, or the columns were misread.
    const stated = iValue >= 0 ? cleanNum(c[iValue] ?? '') : null;
    if (price !== null && stated !== null && stated > 0) {
      const dev = (Math.abs(qty * price - stated) / stated) * 100;
      if (dev > 1) continue;
    }

    out.push({
      key: isin ?? syntheticDematKey(name),
      isin,
      name,
      qty,
      costBasis: null, // see the note above on Paid Up Value
      price,
    });
  }
  return out;
}

// ── CDSL transaction statement (DPC9) ────────────────────────────────────

export interface DematMovement {
  isin: string;
  name: string;
  /** ISO date. */
  date: string;
  /** e.g. INTDEP-CR, CA-GSec Allotment, CA-Bonus, CA-Split. */
  type: string;
  units: number | null;
  /** True when the units genuinely originated here (allotment, bonus). */
  isAcquisition: boolean;
  /** True when units merely arrived from another demat account. */
  isTransferIn: boolean;
}

/**
 * Parses a CDSL "Transaction Statement" (DPC9).
 *
 * ── 🔴 A TRANSFER-IN IS NOT A PURCHASE ───────────────────────────────────
 * Every equity in this account arrived as `INTDEP-CR` — an inter-depository
 * transfer from another demat account. The shares were bought BEFORE that, in
 * the source account, so the transfer date is NOT the acquisition date.
 *
 * Using it as one would understate the holding period, which sounds harmless
 * (it over-taxes) but produces actively wrong advice: "wait 90 days for
 * long-term" on a position that has been long-term for years.
 *
 * What a transfer date IS, reliably, is an UPPER BOUND on the acquisition
 * date — and therefore a LOWER bound on holding period. That is enough to
 * prove long-term status, which is what `Holding.acquiredWindow.latest`
 * records.
 *
 * `CA-GSec Allotment` and `CA-Bonus` are different: those units came into
 * existence here, so the date IS the acquisition date and a real lot can be
 * written. `CA-Split` and `CA-Rearrangement` change the unit count without
 * changing when anything was acquired.
 *
 * 🔐 The statement's header carries DP ID, Client ID, the holder's name,
 * address, email and mobile. Only ISIN blocks and dated movement rows are
 * read.
 */
export function parseCdslTransactions(text: string): DematMovement[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out: DematMovement[] = [];

  let isin = '';
  let name = '';
  let pending: { date: string; type: string } | null = null;

  const flush = (units: number | null) => {
    if (!pending || !isin) return;
    const t = pending.type;
    out.push({
      isin,
      name,
      date: pending.date,
      type: t,
      units,
      isAcquisition: /allotment|bonus|ipo|purchase|buy/i.test(t),
      isTransferIn: /INTDEP-CR|^CR$|receipt/i.test(t),
    });
    pending = null;
  };

  for (const line of lines) {
    const head = line.match(/ISIN\s*:\s*(IN[EF0-9][0-9A-Z]{9})/);
    if (head) {
      flush(null);
      isin = head[1];
      name = '';
      continue;
    }
    if (!isin) continue;
    if (!name && /[A-Z]{4}/.test(line) && !/^(Date|Settlement|Credit|Particulars)|Security Type/i.test(line)) {
      name = line;
      continue;
    }

    const tx = line.match(/^(\d{2}-\d{2}-\d{4})\s+(.*)$/);
    if (tx) {
      flush(null);
      if (/opening balance|closing balance/i.test(tx[2])) continue;
      const [d, m, y] = tx[1].split('-');
      pending = { date: `${y}-${m}-${d}`, type: tx[2].trim() };
      continue;
    }

    // The quantity lands on a later line: "20.000   20.000" (credit, balance).
    if (pending) {
      const nums = line.match(/^([\d,]+\.\d{3})(?:\s+([\d,]+\.\d{3}))?$/);
      if (nums) flush(Number(nums[1].replace(/,/g, '')));
    }
  }
  flush(null);
  return out;
}

/**
 * Reduces movements to one bound per ISIN.
 *
 * `latest` is the most recent credit: if even the NEWEST units are past the
 * long-term gate, the whole holding is. Acquisitions (allotment, bonus) are
 * returned separately because those dates are real and can become lots.
 */
export function boundsFromMovements(
  movements: DematMovement[],
): { isin: string; name: string; earliestCredit: string; latestCredit: string; realAcquisitions: DematMovement[] }[] {
  const byIsin = new Map<string, DematMovement[]>();
  for (const m of movements) {
    // Corporate actions COUNT for the bound, even though they are not
    // acquisitions. A split or demerger mints a new ISIN, and the units in it
    // appear on that date — so it is an upper bound on acquisition just as a
    // transfer is (the underlying was owned earlier, and the tax date carries
    // over). Excluding them left five holdings — Tata Steel post-split, ITC
    // Hotels and Jio Financial post-demerger among them — with no bound at all.
    if (m.units === null || m.units <= 0) continue;
    const list = byIsin.get(m.isin) ?? [];
    list.push(m);
    byIsin.set(m.isin, list);
  }

  return [...byIsin.entries()].map(([isin, list]) => {
    const dates = list.map((m) => m.date).sort();
    return {
      isin,
      name: list[0].name,
      earliestCredit: dates[0],
      latestCredit: dates[dates.length - 1],
      realAcquisitions: list.filter((m) => m.isAcquisition && m.units !== null),
    };
  });
}
