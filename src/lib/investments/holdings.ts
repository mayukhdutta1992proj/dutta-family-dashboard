// src/lib/investments/holdings.ts
// ─────────────────────────────────────────────────────────────────────────────
// The holdings ledger — the app's own consolidated statement.
//
// PURE — no I/O. Directly unit-testable, same discipline as goals.ts.
//
// ── The core insight ─────────────────────────────────────────────────────
// No single source is complete. CAS covers every folio on the PAN but reports
// cost basis as 0.00 for demat rows; the Groww export has that cost basis but
// no acquisition dates and goes stale for folios it doesn't service; MF Central
// does not in practice yield a genuinely consolidated statement. Reconciling
// SNAPSHOTS is unwinnable — they're as-of different dates and each refreshes on
// its own schedule.
//
// So the canonical record is NOT any uploaded file. It is this ledger,
// accumulated across imports. No individual upload need be complete;
// completeness is built up over time and reported honestly.
//
// ── Six rules, each learned from a real failure ──────────────────────────
//
//   1. 🚫 ABSENCE ≠ DISPOSAL. A holding missing from an upload was not sold —
//      that source simply doesn't cover it. Only an explicit redemption
//      removes units. Without this rule every import silently deletes whatever
//      the file happened to omit. This is the single most dangerous bug
//      available in this subsystem.
//
//   2. MERGE UNITS, NEVER VALUES. Both files state a current value and those
//      always conflict on as-of date. Units are a fact; value is derived as
//      `units × today's NAV`. Never persist a file-stated value.
//
//   3. 🔑 THE LEDGER KEYS ON ISIN — THE SCHEME — NOT ON folio+ISIN.
//      This was `folio|ISIN` until 2026-08-29 and the change is load-bearing.
//      The same scheme genuinely IS held under several folios (HDFC Mid Cap
//      under 42619774 and 10202934), so folio detail must be kept — but it is
//      kept as a `folios[]` breakdown INSIDE the scheme row, not as the
//      identity of the row.
//
//      Why: INDmoney, the only automatic daily source, returns one row per
//      folio with NOTHING that identifies which folio it is. Its whole payload
//      is 14 fields and every one is either shared across a folio pair
//      (`investment_code` is per SCHEME, `broker` repeats, `unit_price` is
//      identical) or a measurement that moves with every SIP (`total_units`,
//      `invested_amount`, `market_value`, ...). Row order is randomised on
//      every fetch, so position is not a key either. `mf_sips` is empty and
//      carries no folio field.
//
//      A folio-keyed ledger therefore forced a GUESS on every automatic
//      import — matching INDmoney's units against the ledger's. Units are a
//      measurement, not an identifier: they change with every SIP, and two
//      folios of one scheme can converge or cross. Keying on the scheme
//      dissolves the problem rather than working around it, because the
//      scheme-level total is exact and needs no guessing:
//      202.16 + 779.29 = 981.45 units of HDFC Mid Cap, unambiguously.
//
//      Nothing is lost. Folios matter for ELSS per-installment lock-in and
//      FIFO tax lots — both of which need acquisition dates, which INDmoney
//      does not carry either. Folio-level truth comes from CAS, which has real
//      folio numbers, and lands in `folios[]` and `lots[]`.
//
//   4. PER-FIELD PRECEDENCE, not per-source. CAS wins on acquisition dates
//      (nothing else has them) and on units (registrar record). Groww wins on
//      cost basis for demat rows (CAS reports 0.00 there). Neither source
//      wins outright.
//
//   5. CONFLICTS ARE RECORDED, NEVER SILENTLY RESOLVED. A units disagreement
//      is surfaced with both sources for the user to judge.
//
//   6. INDMONEY MUST NEVER WRITE `folios[]`. It cannot know which folio a row
//      belongs to, so anything it contributed there would be a fabrication
//      wearing the costume of a registrar record. It sets scheme totals only.
// ─────────────────────────────────────────────────────────────────────────────

export type HoldingSource = 'manual' | 'cas' | 'groww' | 'indmoney' | 'sip_projection';

/** Registrar record outranks platform record; a projection outranks nothing. */
const SOURCE_RANK: Record<HoldingSource, number> = {
  cas: 4,
  groww: 3,
  indmoney: 3,
  manual: 2,
  sip_projection: 1,
};

/**
 * Sources permitted to state a folio number. INDmoney is deliberately absent —
 * see rule 6. This is enforced in code, not left to convention.
 */
const FOLIO_CAPABLE: ReadonlySet<HoldingSource> = new Set<HoldingSource>([
  'cas',
  'groww',
  'manual',
]);

/**
 * `SGB` is its own form, not a flavour of EQUITY.
 *
 * A Sovereign Gold Bond is a government bond tracking gold: different asset
 * class, different tax regime (exempt at maturity for an original-issue
 * holder), and its own allocation band. Filed as EQUITY it put ₹3.14L of gold
 * into the "Indian stocks" figure — 67% of that sleeve, and not a stock.
 */
export type HoldingForm = 'SOA' | 'DEMAT' | 'EQUITY' | 'SGB' | 'US';

export interface Provenanced<T> {
  value: T;
  source: HoldingSource;
  /** ISO date (YYYY-MM-DD) the source is current as of. */
  asOf: string;
}

export interface TaxLot {
  /** ISO date. The whole reason CAS matters — nothing else carries this. */
  acquiredOn: string;
  units: number;
  navAtPurchase: number | null;
  amountInr: number | null;
  source: HoldingSource;
}

/**
 * One folio's slice of a scheme. Populated ONLY by sources that actually know
 * the folio number (rule 6) — never inferred from unit counts.
 */
export interface FolioBreakdown {
  folioNo: string;
  units: number;
  source: HoldingSource;
  asOf: string;
}

export type HoldingFlag =
  | 'no_acquisition_date'
  | 'units_conflict'
  | 'cost_basis_missing'
  | 'dormant_zero_balance'
  | 'incomplete_lot_history'
  | 'no_folio_detail'
  | 'folio_units_stale'
  | 'redemptions_inferred';

export interface Conflict {
  field: 'units' | 'costBasis';
  sourceA: HoldingSource;
  valueA: number;
  asOfA: string;
  sourceB: HoldingSource;
  valueB: number;
  asOfB: string;
}

export interface Holding {
  /** The ISIN. One row per scheme — see rule 3. */
  key: string;
  isin: string;
  schemeName: string;
  form: HoldingForm;
  /** Scheme-level total across every folio. */
  units: Provenanced<number>;
  costBasis: Provenanced<number> | null;
  /** Per-folio split, from folio-capable sources only. May be empty. */
  folios: FolioBreakdown[];
  /**
   * Last observed unit price, for instruments AMFI does not publish — i.e. US
   * stocks and ETFs.
   *
   * This is NOT a violation of rule 2. Rule 2 forbids persisting a file-stated
   * VALUE; a price is an observed ACTUAL from a named source with its own
   * as-of date, exactly like an AMFI NAV, and value is still DERIVED as
   * units x price at render time. Indian MFs leave this null and are valued
   * from the live AMFI feed.
   */
  lastPrice?: Provenanced<number> | null;
  /**
   * A stated bound on WHEN this holding was acquired, for positions with no
   * per-lot dates.
   *
   * Not a substitute for lots, and never used to invent one. Its only job is
   * to settle the holding-period question when the answer is determinate
   * regardless of the exact date: if the EARLIEST possible acquisition is
   * still inside the long-term gate, then every unit is short-term, full stop.
   * Six US holdings are in exactly that position — all bought in 2026, against
   * a 24-month US gate, so none can be long-term before 2028.
   *
   * Combined with a holding-level cost basis this yields a real tax figure
   * without fabricating a single date.
   */
  acquiredWindow?: { earliest: string; latest: string; source: HoldingSource; note?: string } | null;
  /**
   * SGB-specific facts the tax treatment turns on.
   *
   * A Sovereign Gold Bond's gain is exempt ONLY when it was subscribed at
   * original issue AND held to maturity (Finance Act 2026). Both conditions
   * live here so the exit evaluator can say "hold to maturity" with a reason
   * rather than guessing from the name.
   */
  sgbInfo?: { acquisitionRoute: 'original_issue' | 'secondary' | 'unknown'; maturityDate: string } | null;
  lots: TaxLot[];
  flags: HoldingFlag[];
  conflicts: Conflict[];
  updatedAt: number;
}

/** One row as parsed from any source, before it enters the ledger. */
export interface IncomingHolding {
  /** Null for sources that don't know it (INDmoney). Ignored unless the source is folio-capable. */
  folioNo?: string | null;
  isin: string;
  schemeName: string;
  form: HoldingForm;
  units: number;
  costBasis?: number | null;
  /** Required for US instruments; omit for Indian MFs (AMFI supplies the NAV). */
  lastPrice?: number | null;
  lots?: TaxLot[];
  source: HoldingSource;
  asOf: string;
}

/**
 * CAS folio numbers carry sub-codes (`10202934/33`) while Groww shows them
 * bare (`10202934`). Strip before keying or the same folio reads as two.
 */
export function normaliseFolio(folio: string | null | undefined): string | null {
  if (!folio) return null;
  const stripped = folio.split('/')[0].trim();
  return stripped || null;
}

/**
 * ISINs are `IN` + E (equity/debt) | F (mutual funds) | a digit (government
 * securities, incl. SGBs) + 9 more.
 *
 * Widened once from `INE|INF` because SGBs use `IN0` — that earlier regex
 * silently dropped ₹2.8L of gold and produced a wrong "increase gold"
 * recommendation. But a bare `IN` + 10 overshot the other way: it matched
 * INZ000208032, a SEBI registration number printed in a statement footer,
 * which created a phantom scheme block. A pattern must not match the wrong
 * things either.
 */
export const ISIN_PATTERN = /^IN[EF0-9][0-9A-Z]{9}$/;

export function isValidIsin(isin: string): boolean {
  return ISIN_PATTERN.test(isin.trim().toUpperCase());
}

/**
 * Prefixes for instruments that genuinely have no ISIN in their source.
 *
 * `US:`    INDmoney's US rows carry no ticker and no ISIN, only an
 *          `investment_code` (rule 33).
 * `DEMAT:` HDFC's Invest Right CSV lists holdings by descriptive name with no
 *          ISIN column at all — the SGB reaches the ledger only this way.
 *
 * Deliberately a short closed list, not a general escape hatch: a key that is
 * neither a real ISIN nor one of these is a bug, and should still be refused.
 */
const SYNTHETIC_KEY_PREFIXES = ['US:', 'DEMAT:'] as const;

/**
 * A `US:` key must be `US:<digits>` — INDmoney's numeric `investment_code`.
 *
 * 🔴 THIS SHAPE IS ENFORCED BECAUSE A SECOND KEY SCHEME GOT IN. The prefix
 * check alone accepted any suffix, so the same six US positions were written a
 * second time as `US:VOO`, `US:QQQ`, `US:NVDA`… beside their real
 * `US:118951`, `US:112491`, `US:115382` rows. Firestore ids were unique, so
 * nothing complained — but the ledger then held every US holding TWICE. The
 * portfolio total double-counted the sleeve (₹24,331), which inflated
 * accumulated savings and understated the required monthly contribution; the
 * contribution plan split US money across 12 rows instead of 6; and two rows
 * sharing a display name produced duplicate React keys, which is the only
 * reason it was noticed at all.
 *
 * A ticker is not an `investment_code`. Refusing the shape at the door is what
 * stops a third scheme appearing later — `import-indmoney` already writes only
 * the numeric form, so nothing legitimate is excluded.
 */
const US_KEY_PATTERN = /^US:\d+$/;

/** A real ISIN, or one of the documented synthetic keys. */
export function isValidHoldingKey(key: string): boolean {
  const k = key.trim().toUpperCase();
  if (isValidIsin(k)) return true;
  if (k.startsWith('US:')) return US_KEY_PATTERN.test(k);
  return SYNTHETIC_KEY_PREFIXES.some((p) => k.startsWith(p) && k.length > p.length + 2);
}

/** The ledger key is the ISIN alone — see rule 3. */
export function holdingKey(isin: string): string {
  return isin.trim().toUpperCase();
}

/**
 * The FIFO-surviving lots of a holding whose purchase history exceeds its
 * units — i.e. units were redeemed and the redemption is not in the file.
 *
 * ── Why this is inference and not invention ──────────────────────────────
 * A purchases-only source (the CAMS ELSS statement says so in its own header)
 * records every buy and no sell. Three schemes here show it plainly:
 * Aditya Birla ELSS has 3,493.863 units purchased against 2,120.890 held, so
 * 1,372.973 units left at some point.
 *
 * Indian mutual funds are taxed FIFO, and units are fungible, so WHICH lots
 * survive is not a guess — it is determined: the oldest units are the ones
 * that went. Consuming from the front reconstructs the surviving lots exactly,
 * and with them the acquisition dates that tax and lock-in need.
 *
 * ⚠️ What this does NOT do: recover the redemption's own date or proceeds, so
 * realised gains are still unknown. And it assumes the excess is a redemption
 * rather than, say, a bonus issue or a transfer out — which is why the holding
 * is flagged `redemptions_inferred` rather than treated as fully documented.
 *
 * The stored lots are never modified. This is a derived view.
 */
export function survivingLotsFifo(lots: TaxLot[], heldUnits: number): TaxLot[] {
  const ordered = lots
    .filter((l) => l.units > 0)
    .slice()
    .sort((a, b) => a.acquiredOn.localeCompare(b.acquiredOn));

  const total = ordered.reduce((s, l) => s + l.units, 0);
  let toConsume = total - heldUnits;
  if (toConsume <= UNITS_EPSILON) return ordered;

  const out: TaxLot[] = [];
  for (const lot of ordered) {
    if (toConsume <= UNITS_EPSILON) { out.push(lot); continue; }
    if (lot.units <= toConsume + UNITS_EPSILON) {
      toConsume -= lot.units;            // this lot was fully redeemed
      continue;
    }
    // Partially redeemed: the remainder keeps its original date and NAV, and
    // its amount is scaled so cost basis stays consistent with the units left.
    const remaining = lot.units - toConsume;
    const ratio = remaining / lot.units;
    out.push({
      ...lot,
      units: remaining,
      amountInr: lot.amountInr === null ? null : lot.amountInr * ratio,
    });
    toConsume = 0;
  }
  return out;
}

/** Folio units drifting further than this from the scheme total means stale folio detail. */
export const FOLIO_UNITS_TOLERANCE_PCT = 0.5;

/**
 * Below this, two unit counts are the SAME number.
 *
 * Units were compared with `!==`, which is wrong for a value produced by
 * ADDITION: summing INDmoney's two HDFC Mid Cap rows gives 981.4499999999999
 * on one pass and 981.45 on another, so every import logged a "units conflict"
 * between a source and itself. Two schemes carried four bogus conflicts each,
 * growing by one per import.
 *
 * 1e-6 units is far below anything a statement reports (3dp for mutual funds)
 * and worth a fraction of a paisa even for a US fractional share, so no real
 * change can hide beneath it.
 */
export const UNITS_EPSILON = 1e-6;

function unitsDiffer(a: number, b: number): boolean {
  return Math.abs(a - b) > UNITS_EPSILON;
}

/**
 * Drops conflicts that are not real, and collapses repeats.
 *
 * Runs on every merge so stored rows heal themselves — mergeHolding only ever
 * APPENDED, so the bogus entries already written would otherwise sit there
 * forever. Two things are removed: pairs that agree within UNITS_EPSILON (a
 * float artefact, never a disagreement) and exact duplicates of a conflict
 * already recorded.
 */
export function pruneConflicts(conflicts: Conflict[]): Conflict[] {
  const seen = new Set<string>();
  const out: Conflict[] = [];
  for (const c of conflicts) {
    if (c.field === 'units' && !unitsDiffer(c.valueA, c.valueB)) continue;
    const key = `${c.field}|${c.sourceA}|${c.valueA}|${c.asOfA}|${c.sourceB}|${c.valueB}|${c.asOfB}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

function newer(a: string, b: string): boolean {
  return new Date(a).getTime() > new Date(b).getTime();
}

function computeFlags(h: Holding): HoldingFlag[] {
  const flags = new Set<HoldingFlag>();

  if (h.lots.length === 0) flags.add('no_acquisition_date');
  if (h.costBasis === null) flags.add('cost_basis_missing');
  if (h.units.value === 0) flags.add('dormant_zero_balance');
  if (h.conflicts.some((c) => c.field === 'units')) flags.add('units_conflict');
  // Folios are a mutual-fund concept; a US stock has none and never will, so
  // flagging it as missing detail would be permanent, unactionable noise.
  if (h.folios.length === 0 && h.form !== 'US' && h.form !== 'SGB') flags.add('no_folio_detail');

  // Completeness detector, free from the data shapes: CAS is lot-level while
  // the Groww export is holding-level. If the lots sum below the holding-level
  // units, transaction history for that folio is incomplete — and we know
  // exactly which scheme, rather than the user discovering it later via wrong
  // tax figures.
  if (h.lots.length > 0) {
    const lotUnits = h.lots.reduce((s, l) => s + l.units, 0);
    // Two different conditions, and only one of them is a dead end:
    //   lots  <  units  → purchases are MISSING. Cost basis for the unexplained
    //                      units is unknowable, so tax cannot be computed.
    //   lots  >  units  → a redemption is missing. Recoverable: FIFO says the
    //                      oldest units went, so the survivors are determined.
    // Reporting both as `incomplete_lot_history` made three schemes look like
    // dead ends when their tax was fully derivable.
    if (lotUnits < h.units.value - 0.001) flags.add('incomplete_lot_history');
    else if (lotUnits > h.units.value + 0.001) flags.add('redemptions_inferred');
  }

  // The checksum the new key structure buys us: INDmoney's scheme total is
  // daily-fresh, the folio split comes from a monthly statement. When they
  // diverge, the folio detail is stale — which is information, not an error.
  // This replaces the old guesswork with an honest signal.
  if (h.folios.length > 0 && h.units.value > 0) {
    const folioUnits = h.folios.reduce((s, f) => s + f.units, 0);
    const driftPct = (Math.abs(folioUnits - h.units.value) / h.units.value) * 100;
    if (driftPct > FOLIO_UNITS_TOLERANCE_PCT) flags.add('folio_units_stale');
  }

  return [...flags];
}

/** Merges folio slices by folio number, newest as-of winning. Absence ≠ disposal. */
function mergeFolios(existing: FolioBreakdown[], incoming: FolioBreakdown[]): FolioBreakdown[] {
  const byFolio = new Map(existing.map((f) => [f.folioNo, f]));
  for (const f of incoming) {
    const prev = byFolio.get(f.folioNo);
    if (!prev || newer(f.asOf, prev.asOf) || SOURCE_RANK[f.source] > SOURCE_RANK[prev.source]) {
      byFolio.set(f.folioNo, f);
    }
  }
  return [...byFolio.values()].sort((a, b) => a.folioNo.localeCompare(b.folioNo));
}

/**
 * All of one source's rows for one scheme, already summed.
 *
 * This is the step that makes a scheme-keyed ledger work: CAS hands us one row
 * per folio and INDmoney hands us one row per folio-it-cannot-name, and both
 * collapse to a single scheme total the same way — by addition, which needs no
 * identification of anything.
 */
interface SchemeAggregate {
  isin: string;
  schemeName: string;
  form: HoldingForm;
  source: HoldingSource;
  asOf: string;
  units: number;
  costBasis: number | null;
  lastPrice: number | null;
  folios: FolioBreakdown[];
  lots: TaxLot[];
  rowCount: number;
}

export function aggregateBySchemeAndSource(incoming: IncomingHolding[]): SchemeAggregate[] {
  const groups = new Map<string, SchemeAggregate>();

  for (const row of incoming) {
    const isin = holdingKey(row.isin);
    const gk = `${isin}|${row.source}`;
    let g = groups.get(gk);
    if (!g) {
      g = {
        isin,
        schemeName: row.schemeName.trim(),
        form: row.form,
        source: row.source,
        asOf: row.asOf,
        units: 0,
        costBasis: null,
        lastPrice: null,
        folios: [],
        lots: [],
        rowCount: 0,
      };
      groups.set(gk, g);
    }

    g.units += row.units;
    g.rowCount += 1;
    if (row.costBasis !== undefined && row.costBasis !== null) {
      g.costBasis = (g.costBasis ?? 0) + row.costBasis;
    }
    if (newer(row.asOf, g.asOf)) g.asOf = row.asOf;
    // A price is per-instrument, so it is taken, never summed like units.
    if (row.lastPrice !== undefined && row.lastPrice !== null) g.lastPrice = row.lastPrice;
    if (row.lots?.length) g.lots.push(...row.lots);

    // Rule 6, enforced: only a source that genuinely knows the folio may
    // contribute one. An INDmoney row carrying a folio would be a guess.
    const folio = normaliseFolio(row.folioNo);
    if (folio && FOLIO_CAPABLE.has(row.source)) {
      g.folios.push({ folioNo: folio, units: row.units, source: row.source, asOf: row.asOf });
    }
  }

  return [...groups.values()];
}

/**
 * Merges one source's aggregated scheme figures into an existing holding.
 *
 * Never deletes. Never overwrites a better-sourced field with a worse one.
 * Records disagreement rather than picking a winner silently.
 */
export function mergeHolding(existing: Holding | undefined, agg: SchemeAggregate): Holding {
  if (!existing) {
    const created: Holding = {
      key: agg.isin,
      isin: agg.isin,
      schemeName: agg.schemeName,
      form: agg.form,
      units: { value: agg.units, source: agg.source, asOf: agg.asOf },
      costBasis:
        agg.costBasis !== null
          ? { value: agg.costBasis, source: agg.source, asOf: agg.asOf }
          : null,
      lastPrice:
        agg.lastPrice !== null
          ? { value: agg.lastPrice, source: agg.source, asOf: agg.asOf }
          : null,
      folios: mergeFolios([], agg.folios),
      lots: [...agg.lots].sort((a, b) => a.acquiredOn.localeCompare(b.acquiredOn)),
      flags: [],
      conflicts: [],
      updatedAt: Date.now(),
    };
    created.flags = computeFlags(created);
    return created;
  }

  const merged: Holding = {
    ...existing,
    // Prune on the way in, so rows written before UNITS_EPSILON existed shed
    // their false conflicts the next time anything touches them.
    conflicts: pruneConflicts(existing.conflicts),
    lots: [...existing.lots],
    folios: [...existing.folios],
  };

  // ── Units: newest as-of wins; a real disagreement is recorded ──
  if (unitsDiffer(agg.units, existing.units.value)) {
    const sameDate = agg.asOf === existing.units.asOf;
    const incomingIsNewer = newer(agg.asOf, existing.units.asOf);

    // Only a same-date disagreement is a genuine conflict. Different dates
    // are just one source being stale, which is expected, not an error.
    if (sameDate) {
      merged.conflicts = pruneConflicts([
        ...merged.conflicts,
        {
          field: 'units',
          sourceA: existing.units.source,
          valueA: existing.units.value,
          asOfA: existing.units.asOf,
          sourceB: agg.source,
          valueB: agg.units,
          asOfB: agg.asOf,
        },
      ]);
      if (SOURCE_RANK[agg.source] > SOURCE_RANK[existing.units.source]) {
        merged.units = { value: agg.units, source: agg.source, asOf: agg.asOf };
      }
    } else if (incomingIsNewer) {
      merged.units = { value: agg.units, source: agg.source, asOf: agg.asOf };
    }
    // else: incoming is older — ignore it, keep what we have
  }

  // ── Cost basis: rank first, then recency. CAS > Groww/INDmoney > manual. ──
  if (agg.costBasis !== null) {
    if (!merged.costBasis) {
      merged.costBasis = { value: agg.costBasis, source: agg.source, asOf: agg.asOf };
    } else {
      const betterSource = SOURCE_RANK[agg.source] > SOURCE_RANK[merged.costBasis.source];
      const sameSourceNewer =
        SOURCE_RANK[agg.source] === SOURCE_RANK[merged.costBasis.source] &&
        newer(agg.asOf, merged.costBasis.asOf);
      if (betterSource || sameSourceNewer) {
        merged.costBasis = { value: agg.costBasis, source: agg.source, asOf: agg.asOf };
      }
    }
  }

  // ── Price: newest wins. Never cleared by a source that doesn't carry one. ──
  if (agg.lastPrice !== null) {
    if (!merged.lastPrice || !newer(merged.lastPrice.asOf, agg.asOf)) {
      merged.lastPrice = { value: agg.lastPrice, source: agg.source, asOf: agg.asOf };
    }
  }

  // ── Folio detail: merged, never cleared by a source that lacks it ──
  if (agg.folios.length > 0) {
    merged.folios = mergeFolios(merged.folios, agg.folios);
  }

  // ── Lots: union, deduped on (date, units, source-rank). A CAS lot replaces
  // a projected lot for the same date — projections are placeholders. ──
  if (agg.lots.length) {
    for (const lot of agg.lots) {
      const idx = merged.lots.findIndex(
        (l) => l.acquiredOn === lot.acquiredOn && Math.abs(l.units - lot.units) < 0.0001,
      );
      if (idx === -1) {
        merged.lots.push(lot);
      } else if (SOURCE_RANK[lot.source] > SOURCE_RANK[merged.lots[idx].source]) {
        merged.lots[idx] = lot;
      }
    }
    merged.lots.sort((a, b) => a.acquiredOn.localeCompare(b.acquiredOn));
  }

  // A better-sourced scheme name is worth taking; CAS text is often mangled
  // ("GROVTH", "NIFTX"), so a cleaner platform name is genuinely preferable.
  if (agg.schemeName && agg.schemeName.length > merged.schemeName.length) {
    merged.schemeName = agg.schemeName;
  }

  merged.updatedAt = Date.now();
  merged.flags = computeFlags(merged);
  return merged;
}

/**
 * Merges a batch of incoming rows into the ledger.
 *
 * 🚫 Holdings already in the ledger but absent from `incoming` are LEFT
 * UNTOUCHED — see rule 1. This function has no code path that removes a
 * holding, by design.
 */
export function mergeLedger(ledger: Holding[], incoming: IncomingHolding[]): Holding[] {
  const byKey = new Map(ledger.map((h) => [h.key, h]));

  for (const agg of aggregateBySchemeAndSource(incoming)) {
    byKey.set(agg.isin, mergeHolding(byKey.get(agg.isin), agg));
  }

  return [...byKey.values()];
}

// ── Coverage: a first-class output, not a debug log ───────────────────────

export interface CoverageReport {
  total: number;
  withFullLotHistory: number;
  unitsOnly: number;
  missingCostBasis: number;
  withConflicts: number;
  dormant: number;
  /** Schemes with no folio breakdown at all — CAS would supply it. */
  withoutFolioDetail: number;
  /** Schemes whose folio split no longer sums to the scheme total. */
  staleFolioDetail: number;
  /** Keys whose tax and lock-in cannot be computed, and why. */
  taxUnavailable: { key: string; schemeName: string; reason: string }[];
  /**
   * Split of the above, because the two states need different actions and
   * reporting them together produced "20 holdings still have no acquisition
   * dates" on a page where 15 of them visibly did.
   */
  missingDates: number;
  partialHistory: number;
}

export function coverageReport(ledger: Holding[]): CoverageReport {
  const taxUnavailable: CoverageReport['taxUnavailable'] = [];

  for (const h of ledger) {
    if (h.flags.includes('no_acquisition_date')) {
      taxUnavailable.push({
        key: h.key,
        schemeName: h.schemeName,
        reason: 'No acquisition dates — import a since-inception CAS to enable tax and lock-in',
      });
    } else if (h.flags.includes('incomplete_lot_history')) {
      const lotUnits = h.lots.reduce((s, l) => s + l.units, 0);
      taxUnavailable.push({
        key: h.key,
        schemeName: h.schemeName,
        reason: `Lots sum to ${lotUnits.toFixed(3)} units against a holding of ${h.units.value.toFixed(3)} — ${(h.units.value - lotUnits).toFixed(3)} units of history missing`,
      });
    }
  }

  return {
    total: ledger.length,
    withFullLotHistory: ledger.filter(
      (h) => h.lots.length > 0 && !h.flags.includes('incomplete_lot_history'),
    ).length,
    unitsOnly: ledger.filter((h) => h.lots.length === 0).length,
    missingCostBasis: ledger.filter((h) => h.flags.includes('cost_basis_missing')).length,
    withConflicts: ledger.filter((h) => h.conflicts.length > 0).length,
    dormant: ledger.filter((h) => h.flags.includes('dormant_zero_balance')).length,
    withoutFolioDetail: ledger.filter((h) => h.flags.includes('no_folio_detail')).length,
    staleFolioDetail: ledger.filter((h) => h.flags.includes('folio_units_stale')).length,
    missingDates: ledger.filter((h) => h.flags.includes('no_acquisition_date')).length,
    partialHistory: ledger.filter((h) => h.flags.includes('incomplete_lot_history')).length,
    taxUnavailable,
  };
}

/**
 * Current value = units × today's NAV. NEVER a file-stated value (rule 2).
 * A holding with no NAV available returns null rather than a stale figure —
 * the user's standing rule is that a financial statement must not guess.
 */
export function currentValue(h: Holding, navByIsin: Record<string, number>): number | null {
  // 🔴 GUARD THE UNITS BEFORE MULTIPLYING. Firestore returns whatever is
  // stored, and a document written by an older importer — or truncated by a
  // partial write — can arrive with `units` absent entirely. This threw
  // "Cannot read properties of undefined", taking down the whole portfolio read
  // because of ONE bad row. A non-finite count is just as bad in the other
  // direction: `NaN * nav` is NaN and `Infinity * nav` is Infinity, and either
  // propagates silently into a rupee total the user is shown.
  //
  // `null` already means "cannot value this holding" to every caller, which is
  // the honest answer for a row we cannot read.
  const units = h?.units?.value;
  if (typeof units !== 'number' || !Number.isFinite(units)) return null;

  const nav = navByIsin[h.isin];
  if (nav !== undefined && Number.isFinite(nav)) return units * nav;
  // AMFI publishes Indian MFs only. US stocks and ETFs are valued from the
  // last price their source reported — still `units x price`, never a
  // source-stated total.
  const px = h.lastPrice?.value;
  if (px !== undefined && Number.isFinite(px)) return units * px;
  return null;
}

export function portfolioValue(
  ledger: Holding[],
  navByIsin: Record<string, number>,
): { total: number; valued: number; unvalued: string[] } {
  let total = 0;
  let valued = 0;
  const unvalued: string[] = [];

  for (const h of ledger) {
    const v = currentValue(h, navByIsin);
    if (v === null) {
      unvalued.push(h.schemeName);
    } else {
      total += v;
      valued += 1;
    }
  }
  return { total, valued, unvalued };
}

// ── Change since the last daily mark ────────────────────────────────────────

export interface ValueChange {
  /** What the PRICE did: performance, and the only thing coloured green/red. */
  priceChangeInr: number;
  /** Price change against the value that was already there. */
  priceChangePct: number;
  /** Value added (+) or removed (−) by units arriving or leaving. Not performance. */
  newMoneyInr: number;
}

/**
 * Splits a holding's change in value into PRICE MOVEMENT and NEW MONEY.
 *
 * 🔴 A BARE VALUE DELTA IS MISLEADING EXACTLY WHEN IT IS MOST LOOKED AT. Value
 * is `units × price`, so it moves for two unrelated reasons: the fund gained or
 * lost, or the user bought or sold. Reporting the difference as one number
 * meant that the first Holdings view after a sync showed a ₹1,100 contribution
 * as a ₹1,100 green "gain" — the fund had done nothing. The user asked how
 * their funds were *growing*, and a position delta does not answer that.
 *
 * The decomposition is exact, not an approximation:
 *
 *   price    = unitsBefore × (priceNow − priceBefore)
 *   newMoney = (unitsNow − unitsBefore) × priceNow
 *   ------------------------------------------------
 *   sum      = unitsNow×priceNow − unitsBefore×priceBefore = valueNow − valueBefore
 *
 * Prices are DERIVED as `value ÷ units` rather than stored separately, because
 * that is precisely how `currentValue()` built the value in the first place —
 * storing a second copy would let the two disagree.
 *
 * Both edges degenerate safely: with no units before, nothing could have moved
 * in price, so the whole change is new money; with no units now, the position
 * is gone and the whole change is a withdrawal.
 */
export function splitValueChange(opts: {
  valueBefore: number;
  unitsBefore: number;
  valueNow: number;
  unitsNow: number;
}): ValueChange {
  const { valueBefore, unitsBefore, valueNow, unitsNow } = opts;
  const total = valueNow - valueBefore;
  const pct = (n: number) => (valueBefore > 0 ? (n / valueBefore) * 100 : 0);

  // Nothing held before: there was no price to move.
  if (!(unitsBefore > 0)) return { priceChangeInr: 0, priceChangePct: 0, newMoneyInr: total };
  // Nothing held now: the position left; none of the change is performance.
  if (!(unitsNow > 0)) return { priceChangeInr: 0, priceChangePct: 0, newMoneyInr: total };

  const priceBefore = valueBefore / unitsBefore;
  const priceNow = valueNow / unitsNow;

  const priceChangeInr = unitsBefore * (priceNow - priceBefore);
  // Taken as the REMAINDER rather than recomputed, so the two parts always sum
  // to the total exactly — no floating-point gap for the reader to notice.
  const newMoneyInr = total - priceChangeInr;

  return { priceChangeInr, priceChangePct: pct(priceChangeInr), newMoneyInr };
}

// ── A provider re-keying an existing holding ────────────────────────────────

/**
 * Finds an existing holding that an incoming row appears to be a RE-KEYED copy
 * of: same sleeve, same display name, different key.
 *
 * 🔴 THIS MUST NEVER CATCH A GENUINELY NEW HOLDING. Its whole purpose is to
 * stop a provider's changed identifier from minting a second row for a position
 * already held (`US:118951` becoming `US:VOO` duplicated the entire US sleeve
 * twice over — see rule 75). A new stock arriving from INDmoney — Meta, say —
 * shares its name with nothing already in the ledger, so it matches nothing
 * here and imports normally. That is the case this function has to keep right,
 * and it is the one a test pins.
 *
 * Matching is on the NAME alone, deliberately narrow: the caller REFUSES the
 * write and asks a human rather than merging, so a false positive costs a
 * question while a false negative costs a double-counted portfolio. Units are
 * never consulted — they are a measurement, not an identifier (rule 26).
 */
export function findRekeyedTwin(opts: {
  incomingKey: string;
  incomingSchemeName: string;
  form: Holding['form'];
  ledger: Holding[];
}): Holding | null {
  const name = opts.incomingSchemeName.trim().toUpperCase();
  if (!name) return null;
  return (
    opts.ledger.find(
      (h) =>
        h.form === opts.form &&
        h.key !== opts.incomingKey &&
        h.schemeName.trim().toUpperCase() === name,
    ) ?? null
  );
}
