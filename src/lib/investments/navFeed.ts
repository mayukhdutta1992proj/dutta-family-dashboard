// src/lib/investments/navFeed.ts
import { memoWithTtl, FEED_CACHE_TTL_MS } from './marketData';
// ─────────────────────────────────────────────────────────────────────────────
// Indian mutual fund NAVs, keyed by ISIN.
//
// This is the piece that makes the ledger self-updating. Units are slow-moving
// state (they change when you transact); NAV is the fast-moving part. Splitting
// them means the portfolio can be daily-accurate with no manual entry between
// statement imports:
//
//     current value = units (from the ledger) × NAV (fetched daily)
//
// ISIN is the join key throughout — CAS lists it, AMFI publishes it, the ledger
// dedupes on it. That is what lets this work with no credential of any kind.
//
// ⚠️ Every automated holdings route is closed and should not be re-planned:
//   - MF Central's API was closed by AMFI directive (Sept 2025) to third parties
//   - Account Aggregator needs FIU registration — B2B, unavailable to a personal app
//   - Groww's MCP explicitly returns "doesn't support mutual fund details"
//   - CASParser-style SaaS is paid AND ships the whole statement to a third party
// AMFI's public NAV file is the route that works, and it is free and keyless.
//
// 🔒 Public data. No credentials. See CLAUDE.md rule 23.
// ─────────────────────────────────────────────────────────────────────────────

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const TIMEOUT_MS = 15_000; // the AMFI file is ~1.5MB

export interface NavRecord {
  isin: string;
  schemeCode: string;
  /** Base scheme name only — AMFI's column 3, e.g. "SBI Small Cap Fund". */
  schemeName: string;
  /**
   * Scheme name PLUS plan and option, e.g. "SBI Small Cap Fund Direct Plan
   * Growth". Load-bearing for name matching: plan (Direct/Regular) and option
   * (Growth/IDCW) are different ISINs with different NAVs, and they live in
   * separate columns. An early version stored only `schemeName` and every
   * plan-aware match failed, because no stored name ever contained the word
   * "Direct".
   */
  fullName: string;
  nav: number;
  /** ISO date. AMFI publishes DD-Mon-YYYY. */
  asOf: string;
}

export interface NavSnapshot {
  byIsin: Record<string, NavRecord>;
  source: string;
  fetchedAt: string;
  count: number;
}

/** AMFI publishes DD-Mon-YYYY (e.g. 21-Aug-2026). */
function parseAmfiDate(raw: string): string | null {
  const m = raw.trim().match(/^(\d{2})-([A-Za-z]{3})-(\d{4})$/);
  if (!m) return null;
  const months: Record<string, string> = {
    jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
    jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
  };
  const mm = months[m[2].toLowerCase()];
  return mm ? `${m[3]}-${mm}-${m[1]}` : null;
}

/**
 * AMFI's NAVAll.txt is semicolon-delimited with scheme-type headings
 * interleaved between data rows:
 *
 *   Scheme Code;ISIN Div Payout/ISIN Growth;ISIN Div Reinvestment;Scheme Name;
 *   Plan;Option;Net Asset Value;Date            <- 8 columns as of 2026-08
 *
 * A scheme can list TWO ISINs (growth and dividend-reinvestment); both are
 * indexed, because a CAS row may reference either.
 */
export function parseAmfiNavAll(text: string): Record<string, NavRecord> {
  const byIsin: Record<string, NavRecord> = {};

  for (const line of text.split(/\r?\n/)) {
    if (!line.includes(';')) continue; // heading or blank
    const parts = line.split(';');
    if (parts.length < 6) continue;

    if (parts[0].trim().toLowerCase().startsWith('scheme code')) continue;

    const schemeCode = parts[0];
    const isinGrowth = parts[1];
    const isinReinvest = parts[2];
    const schemeName = parts[3];
    // ⚠️ NAV and Date are read from the END of the row, not by fixed index.
    // AMFI's column count is NOT stable: as of 2026-08 it is 8 columns
    // (Plan and Option were inserted before NAV/Date); it was previously 6.
    // A positional 6-column parser silently read *Plan* as the NAV and
    // yielded zero usable rows — caught only by the "too few schemes" guard
    // in fetchNavSnapshot(). Reading from the end is stable across both
    // layouts and any future column added in the middle.
    const navRaw = parts[parts.length - 2];
    const dateRaw = parts[parts.length - 1];
    const nav = Number(navRaw);
    // AMFI writes "N.A." for schemes with no NAV that day — skip, never zero.
    if (!Number.isFinite(nav) || nav <= 0) continue;

    const asOf = parseAmfiDate(dateRaw || '');
    if (!asOf) continue;

    // Anything between the name and the trailing NAV/Date pair is plan and
    // option in the 8-column layout, and absent in the legacy 6-column one.
    const extras = parts.slice(4, parts.length - 2).map((x) => x.trim()).filter(Boolean);
    const fullName = [schemeName.trim(), ...extras].join(' ').replace(/\s+/g, ' ').trim();

    for (const isin of [isinGrowth, isinReinvest]) {
      const clean = (isin || '').trim().toUpperCase();
      if (!clean || clean === '-' || clean.length < 10) continue;
      byIsin[clean] = {
        isin: clean,
        schemeCode: schemeCode.trim(),
        schemeName: schemeName.trim(),
        fullName,
        nav,
        asOf,
      };
    }
  }
  return byIsin;
}

async function get(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA },
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/**
 * Fetches the full NAV table.
 *
 * `portal.amfiindia.com` is tried first: `www.amfiindia.com` was observed
 * failing from some egress paths during testing, so the ordering is not
 * arbitrary. mfapi.in is not a substitute here — it is per-scheme, so it
 * cannot replace a bulk fetch, and it is listed for per-scheme history only.
 */
/**
 * In-process cache for the NAV table.
 *
 * 🔴 MEASURED, NOT ASSUMED. `fetchNavSnapshot()` downloads AMFI's full NAVAll
 * file and parses 17,756 schemes: 2,616 ms cold and 508–809 ms on every
 * subsequent call, because nothing was memoising it. It has five call sites,
 * and a single page load hits it twice — /investments/goals through both
 * `goals` and `goals/monthly`, /investments through both `us-allocation` and
 * `exit`. That was ~1–1.6 s of duplicated work per page.
 *
 * AMFI publishes ONCE A DAY, so a 15-minute TTL cannot serve a stale figure in
 * any way that matters; it matches the outlook route's own `revalidate = 900`.
 *
 * `inFlight` matters as much as the cache: without it, the concurrent requests
 * a page fires would each start their own download before the first resolved,
 * so the very case being optimised would miss the cache entirely.
 */
/**
 * AMFI publishes ONCE A DAY, so a 15-minute memo cannot serve a stale NAV in
 * any way that matters. Measured before this existed: 2,616 ms cold and
 * 508-809 ms on EVERY later call, with five call sites and two hits per page
 * load — roughly 1-1.6 s of duplicated work per page.
 *
 * Uses the shared `memoWithTtl` rather than its own copy (rule 58).
 */
export const fetchNavSnapshot = memoWithTtl(FEED_CACHE_TTL_MS, fetchNavSnapshotUncached);

/** Clears the memo. Exposed for tests and for a forced refresh. */
export function clearNavCache(): void {
  fetchNavSnapshot.clear();
}

async function fetchNavSnapshotUncached(): Promise<NavSnapshot> {
  const sources = [
    { name: 'AMFI portal', url: 'https://portal.amfiindia.com/spages/NAVAll.txt' },
    { name: 'AMFI www', url: 'https://www.amfiindia.com/spages/NAVAll.txt' },
  ];

  const errors: string[] = [];
  for (const src of sources) {
    try {
      const text = await get(src.url);
      const byIsin = parseAmfiNavAll(text);
      // A parse that yields almost nothing means the format changed —
      // treat it as a failure, not as "no funds today".
      if (Object.keys(byIsin).length < 100) {
        throw new Error(`only ${Object.keys(byIsin).length} schemes parsed — format may have changed`);
      }
      return {
        byIsin,
        source: src.name,
        fetchedAt: new Date().toISOString(),
        count: Object.keys(byIsin).length,
      };
    } catch (err) {
      errors.push(`${src.name}: ${err instanceof Error ? err.message : 'failed'}`);
    }
  }
  throw new Error(`Could not fetch AMFI NAVs — ${errors.join('; ')}`);
}

/** Plain map for the ledger's `currentValue()`, which wants ISIN → number. */
export function navMap(snapshot: NavSnapshot): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [isin, rec] of Object.entries(snapshot.byIsin)) out[isin] = rec.nav;
  return out;
}

// ── Name → ISIN resolution ────────────────────────────────────────────────
// Broker feeds (INDmoney's MF holdings, CAS text, a pasted statement) often
// carry a scheme NAME but no ISIN, while the ledger keys on ISIN. This
// resolves one to the other against the live AMFI table.
//
// It is deliberately conservative: a wrong ISIN is worse than none, because
// it silently attaches a real NAV from somebody else's fund. Verified against
// a real 18-fund portfolio — two naive matches pointed at the wrong fund
// entirely ("Equity & Debt" → a PSU equity fund, "Midcap" → the index fund
// rather than the active one), which is what the plan/type filters and the
// confidence threshold below exist to prevent.

/** Words in nearly every scheme name; they carry no distinguishing signal. */
const NAME_NOISE = new Set([
  'fund', 'direct', 'plan', 'growth', 'the', 'of', 'and', 'option',
  'scheme', 'regular', 'investment',
]);

function nameTokens(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !NAME_NOISE.has(w));
}

export interface IsinMatch {
  isin: string;
  amfiName: string;
  nav: number;
  score: number;
  /** Ratio of the query's distinguishing words that matched. */
  confidence: number;
}

/**
 * Best AMFI match for a scheme name, or null when not confident.
 *
 * Plan (Direct vs Regular) and option (Growth vs IDCW) are treated as HARD
 * filters, not soft signals: they are different ISINs with different NAVs,
 * and picking the wrong one is a silent, plausible-looking error. A name that
 * doesn't say "Direct" is taken to mean Regular — which is correct for this
 * portfolio's several genuinely Regular-plan folios.
 */
export function rankIsinsByName(
  schemeName: string,
  snapshot: NavSnapshot,
  minConfidence = 0.6,
): IsinMatch[] {
  const want = nameTokens(schemeName);
  if (want.length === 0) return [];

  const wantDirect = /\bdirect\b/i.test(schemeName);
  const wantIdcw = /\bidcw\b|dividend/i.test(schemeName);

  const ranked: IsinMatch[] = [];

  for (const rec of Object.values(snapshot.byIsin)) {
    const full = rec.fullName || rec.schemeName;
    const lower = full.toLowerCase();

    const isDirect = /\bdirect\b/.test(lower);
    const isIdcw = /\bidcw\b/.test(lower);
    const isGrowth = /\bgrowth\b/.test(lower);

    if (isDirect !== wantDirect) continue;
    if (isIdcw !== wantIdcw) continue;
    if (!wantIdcw && !isGrowth) continue;

    const have = new Set(nameTokens(full));
    let hits = 0;
    for (const w of want) if (have.has(w)) hits += 1;
    // Penalise very different lengths so a longer, more specific fund name
    // doesn't win on raw overlap alone.
    const score = hits - Math.abs(have.size - want.length) * 0.15;

    if (hits === 0) continue;
    ranked.push({ isin: rec.isin, amfiName: full, nav: rec.nav, score, confidence: hits / want.length });
  }

  ranked.sort((a, b) => b.score - a.score);
  return ranked.filter((r) => r.confidence >= minConfidence);
}

/**
 * The single best name match, or null. Kept for callers that only want a
 * suggestion to show a human — never use it to write a holding. Resolution
 * that reaches the ledger must go through `resolveIsinSafely()`, which proves
 * the match arithmetically.
 */
export function resolveIsinByName(
  schemeName: string,
  snapshot: NavSnapshot,
  minConfidence = 0.6,
): IsinMatch | null {
  return rankIsinsByName(schemeName, snapshot, minConfidence)[0] ?? null;
}

/**
 * The safe way to resolve a name: match, then PROVE it with arithmetic.
 *
 * Name similarity alone is not sufficient and this is measured, not assumed.
 * Against a real 18-fund portfolio the matcher scored 13/15, and both misses
 * were high-confidence:
 *   - "ICICI Prudential Equity & Debt"  → PSU Equity Fund      (100%→ 94.9% off)
 *   - "ICICI Prudential Midcap"         → Nifty Midcap 150 Idx (100%→ 94.7% off)
 * Both were caught by `units × NAV` disagreeing with the value the source
 * itself stated. A fund renamed by the AMC (Equity & Debt → Aggressive
 * Hybrid) will never match by name, so the value check is the only honest
 * arbiter available.
 *
 * Returns `needsReview` rather than a silent best-guess: a wrong ISIN
 * attaches somebody else's NAV to your holding, which is worse than an
 * unresolved row a human can fix.
 */
export interface SafeResolution {
  match: IsinMatch | null;
  verified: boolean;
  needsReview: boolean;
  reason: string;
}

export function resolveIsinSafely(opts: {
  schemeName: string;
  snapshot: NavSnapshot;
  units?: number;
  statedValueInr?: number | null;
  minConfidence?: number;
  tolerancePct?: number;
}): SafeResolution {
  const tolerance = opts.tolerancePct ?? DEFAULT_VALUE_TOLERANCE_PCT;
  const ranked = rankIsinsByName(opts.schemeName, opts.snapshot, opts.minConfidence ?? 0.6);
  if (ranked.length === 0) {
    return { match: null, verified: false, needsReview: true, reason: 'No confident name match in AMFI.' };
  }

  if (opts.units === undefined || !opts.statedValueInr) {
    return {
      match: ranked[0],
      verified: false,
      needsReview: true,
      reason: 'Matched by name only — no stated value to cross-check against, so this needs a look.',
    };
  }

  // Walk the ranking until one candidate PROVES itself, rather than testing
  // only the top name and giving up. The top name is routinely wrong in a way
  // the arithmetic catches: "ICICI Prudential Equity & Debt" ranks PSU Equity
  // first (the AMC renamed the fund to Aggressive Hybrid, so the real one can
  // never win on name), and the correct scheme sat further down the list.
  let firstMiss: { match: IsinMatch; deviationPct: number } | null = null;
  for (const match of ranked) {
    const check = verifyByStatedValue(opts.units, match.nav, opts.statedValueInr, tolerance);
    if (check?.ok) {
      return {
        match,
        verified: true,
        needsReview: false,
        reason: `Matched "${match.amfiName}"; units × NAV agrees within ${check.deviationPct.toFixed(2)}%.`,
      };
    }
    if (check && !firstMiss) firstMiss = { match, deviationPct: check.deviationPct };
  }

  return {
    match: firstMiss?.match ?? ranked[0],
    verified: false,
    needsReview: true,
    reason: firstMiss
      ? `Closest name was "${firstMiss.match.amfiName}", but units × NAV is ` +
        `${firstMiss.deviationPct.toFixed(1)}% away from the stated value — no candidate proved out.`
      : 'No candidate could be cross-checked against the stated value.',
  };
}

/**
 * Cross-checks a resolved ISIN against a value the source already stated:
 * `units × NAV` should land near it. This catches a confident-but-wrong match
 * that name similarity alone would let through — it is how the two bad
 * matches above were found. Returns null when there's nothing to check.
 */
/**
 * How far `units × NAV` may sit from a source's own stated value before the
 * match is rejected.
 *
 * 1.5%, not the 12% this defaulted to originally. Both numbers come from the
 * same published NAV, so a genuine match lands at 0.0–0.5% — every correct row
 * in this portfolio does. The wide band did not buy tolerance, it admitted
 * wrong funds: at 12%, ICICI Prudential MONEY MARKET Fund passed as a stand-in
 * for ICICI Prudential Equity & Debt (8.9% off) and ICICI Prudential LIQUID
 * Fund for ICICI Prudential MidCap (5.1% off). Both would have been written to
 * the ledger as confident matches, attaching the wrong NAV to a real holding.
 */
export const DEFAULT_VALUE_TOLERANCE_PCT = 1.5;

export function verifyByStatedValue(
  units: number,
  nav: number,
  statedValueInr: number | null | undefined,
  tolerancePct: number = DEFAULT_VALUE_TOLERANCE_PCT,
): { ok: boolean; deviationPct: number } | null {
  if (!statedValueInr || statedValueInr <= 0 || !Number.isFinite(units) || units <= 0) return null;
  const calc = units * nav;
  const deviationPct = (Math.abs(calc - statedValueInr) / statedValueInr) * 100;
  return { ok: deviationPct <= tolerancePct, deviationPct };
}
