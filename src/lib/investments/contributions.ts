// src/lib/investments/contributions.ts
// ─────────────────────────────────────────────────────────────────────────────
// The CONTRIBUTION ledger: what the user decided to put in, month by month.
//
// PURE — no I/O. Same discipline as goals.ts and casReminder.ts.
//
// ── Why this is NOT written into `investment_holdings` ───────────────────
// Saving a month's plan records an INTENTION. It is not evidence that money
// moved, that the AMC allotted units, or at what NAV. Adding it to the holdings
// ledger would state, in the same field and with the same authority as a
// registrar's own figure, something the app merely hopes happened.
//
// That is the failure this codebase has hit repeatedly and written rules
// against: rule 39 (only a CAS may set units, because only a CAS states closing
// balances), rule 42 (a statement must never create a holding the user no longer
// owns), rule 34 (contributed and accrued must be reported separately so the
// ACTUAL and the DERIVED never fuse). A planned contribution is the softest
// evidence in the entire system — softer than a purchases-only statement — so it
// gets its OWN collection, and holdings units continue to come only from a
// registrar source.
//
// What this buys: the user gets the tracking they asked for, and the app gains
// something it never had — a record of what was *intended*, which is exactly
// what a later cost-basis reading can be checked against. Reconciliation is the
// step that turns intent into fact, and until it happens the two stay separable.
//
// Reconciliation runs off INDmoney's cost basis, NOT a CAS (§63 / rule 56): it
// needs cost-basis-now against cost-basis-then, not acquisition dates. A CAS is
// still required for FIFO tax and ELSS lock-in, and only for those.
//
// 🔒 Records only. No order, transfer or payment path (rule 23).
// ─────────────────────────────────────────────────────────────────────────────

export type ContributionSleeve = 'india' | 'us_etf' | 'us_stock';

/** Where a row's figure came from — never inferred later. */
export type ContributionSource = 'suggested' | 'user_set';

export interface ContributionRow {
  /** ISIN, or a documented synthetic key (`US:`/`DEMAT:` — rule 45). */
  key: string;
  schemeName: string;
  sleeve: ContributionSleeve;
  amountInr: number;
  source: ContributionSource;
  /**
   * What this row held BEFORE the most recent save changed it, or null if the
   * last save left it alone. Stored rather than recomputed because the previous
   * version is overwritten on merge — without capturing it at write time there
   * is nothing left to compare against.
   */
  previousAmountInr?: number | null;

  /**
   * The holding's cost basis and units AT THE MOMENT THIS WAS SAVED.
   *
   * 🔴 Without this there is nothing to reconcile against. The ledger stores
   * only the CURRENT cost basis and overwrites it on every import, so after the
   * next sync there is no record of what the figure was when the plan was made
   * — and "cost basis rose by ₹11,200" becomes uncomputable. Captured at write
   * time for that reason alone.
   *
   * Null when the holding was not in the ledger yet (a fund added by hand), in
   * which case that row simply cannot be checked and says so.
   */
  baselineCostBasisInr?: number | null;
  baselineUnits?: number | null;

  /**
   * How much of this row has already been CONFIRMED by a reconciliation.
   *
   * 🔴 This is what makes a month amendable after it has been reconciled. Once
   * ₹26,666 is confirmed, that money sits in the holding's cost basis. If the
   * row later rises to ₹30,000, only the ₹3,334 DELTA is still outstanding —
   * reconciling the full ₹30,000 again would look for money that is already
   * counted and report a shortfall that does not exist.
   *
   * Set to the row's amount when a reconciliation succeeds, at which point the
   * baseline is also re-based to the cost basis of that moment.
   */
  reconciledAmountInr?: number | null;
}

export type ReconciliationStatus = 'unreconciled' | 'reconciled';

export interface ContributionRecord {
  /** Calendar month this contribution belongs to, `YYYY-MM`. */
  month: string;
  /** ISO timestamp the record was saved. */
  savedAt: string;
  /** The figure the user entered at the top of the page. */
  monthlyAmountInr: number;
  rows: ContributionRow[];
  /**
   * 1 on the first save, incremented each time a later save actually changed
   * something. Distinguishes "added this month" from "modified since the last
   * save" without the reader having to infer it.
   */
  revision: number;
  reconciliation: ReconciliationStatus;
  /** Set only when reconciled — which document settled it. */
  reconciledAt?: string | null;
  reconciledSource?: string | null;
}

const MS_PER_DAY = 86_400_000;

/**
 * INDmoney reflects a purchase only after it settles, so a plan saved days ago
 * has not necessarily failed to land. Nothing is flagged inside this window.
 *
 * Defined HERE rather than in reconcileContribution.ts because that module
 * imports this one; putting it the other way round would be a cycle.
 */
export const SETTLEMENT_LAG_DAYS = 3;

/** `YYYY-MM` for a date, in local terms — contributions are a calendar concept. */
export function monthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export type ReconcileLevel = 'ok' | 'due';

export interface ReconcileState {
  level: ReconcileLevel;
  /** The month being nudged about, when there is one. */
  month: string | null;
  daysSinceSaved: number | null;
  /** Unreconciled records OLDER than the latest. Reported, never escalated. */
  olderUnreconciledCount: number;
  message: string | null;
}

/**
 * Whether the most recent saved plan is worth nudging about.
 *
 * 🔴 ONLY THE LATEST RECORD IS CONSIDERED, AND IT NEVER ESCALATES.
 *
 * An earlier version escalated to a red "Reconciliation required" at one year,
 * anchored to the OLDEST unreconciled month. Two things were wrong with that.
 *
 * First, it warned about something that risks nothing: contributions are read
 * by this module and the reconcile route alone — the portfolio total, the
 * sleeve figures, exit and tax all derive from `investment_holdings`, which
 * INDmoney refreshes on every sync. An unreconciled month cannot corrupt any
 * displayed number, so the old message's claim that "no figure derived from
 * them can be trusted" was simply false of this app.
 *
 * Second, and worse, with no UI to reconcile a past month that red banner
 * could never be cleared. A permanent un-clearable warning is worse than none:
 * it trains the reader to ignore that part of the screen, including whatever
 * legitimately appears there later — the same failure as the append-only
 * conflicts list in §37.
 *
 * What remains is the one actionable thing: you saved a plan, enough time has
 * passed for it to settle, and you have not checked that it landed. Older
 * records are counted for information and nothing more.
 */
export function reconcileState(records: ContributionRecord[], now: Date): ReconcileState {
  if (records.length === 0) {
    return { level: 'ok', month: null, daysSinceSaved: null, olderUnreconciledCount: 0, message: null };
  }

  // 🔴 The LATEST RECORD, not the latest unreconciled one. Sorting the
  // unreconciled set instead meant a settled August still surfaced an
  // unreconciled February by name — precisely the un-clearable nag about a past
  // month that this rewrite exists to remove. If the most recent plan is
  // reconciled, there is nothing to say.
  const sorted = [...records].sort((a, b) => b.month.localeCompare(a.month));
  const latest = sorted[0];
  const olderUnreconciledCount = sorted
    .slice(1)
    .filter((r) => r.reconciliation !== 'reconciled').length;

  if (latest.reconciliation === 'reconciled') {
    return { level: 'ok', month: null, daysSinceSaved: null, olderUnreconciledCount, message: null };
  }
  // 🔴 AN UNPARSEABLE DATE IS "UNKNOWN", NOT "OVERDUE". `Date.parse` returns NaN
  // on a corrupt `savedAt`, and `NaN < SETTLEMENT_LAG_DAYS` is FALSE — so the
  // settlement guard below was skipped and the month was reported `due` with an
  // age of "NaN days". That asserts a conclusion from information we do not
  // have. With no readable date there is no basis to nag.
  const savedAtMs = Date.parse(latest.savedAt);
  if (!Number.isFinite(savedAtMs)) {
    return { level: 'ok', month: latest.month, daysSinceSaved: null, olderUnreconciledCount, message: null };
  }

  const daysSinceSaved = Math.floor((now.getTime() - savedAtMs) / MS_PER_DAY);

  // Inside the settlement window there is nothing to say — the money may simply
  // not have appeared yet, and reporting that as unchecked is noise.
  if (daysSinceSaved < SETTLEMENT_LAG_DAYS) {
    return { level: 'ok', month: latest.month, daysSinceSaved, olderUnreconciledCount, message: null };
  }

  return {
    level: 'due',
    month: latest.month,
    daysSinceSaved,
    olderUnreconciledCount,
    message:
      `Your ${latest.month} plan has not been checked against what actually went in. ` +
      `Sync INDmoney, then reconcile it from the Holdings page.`,
  };
}

/** Total actually recorded for a month, used to check a save round-trips. */
export function totalOf(rows: ContributionRow[]): number {
  return rows.reduce((s, r) => s + r.amountInr, 0);
}

/** What a holding contributes to a NEW row's baseline snapshot. */
export interface MergeBaseline {
  baselineCostBasisInr: number | null;
  baselineUnits: number | null;
}

export interface MergeResult {
  rows: ContributionRow[];
  /** Keys whose amount or source changed. */
  changed: string[];
  /** Keys not previously in the record. */
  added: string[];
  /**
   * 🔴 THE MONTH'S TOTAL, and the whole reason this is a function.
   *
   * A save MERGES — a fund absent from the submission is KEPT — so the total is
   * a property of the MERGED set, not of what was sent. Computing it on the
   * client (which can only sum its own submission) made a second save overwrite
   * the month rather than add to it: ₹80,000 then ₹20,000 against different
   * funds left the month reading ₹20,000 instead of ₹1,00,000. The rows were
   * right throughout; only the header was wrong, and the header is what feeds
   * the deviation and the FIRE horizon.
   *
   * Only the side that performs the merge may total it.
   */
  totalInr: number;
}

/**
 * Merges one save into the month's existing record. PURE — no Firestore, no
 * transaction — so the rules below are unit-testable, which they were not while
 * this lived inline inside `runTransaction`.
 *
 * Rules, each of which has cost something at least once:
 *   - **Absence is not disposal.** A fund in the stored record but missing from
 *     this submission is KEPT. Absence means the engine stopped suggesting it,
 *     never that the user withdrew a contribution they already recorded.
 *   - **Baselines are captured once.** On a re-save the ORIGINAL
 *     `baselineCostBasisInr` survives, or a month re-saved after the money
 *     landed would reconcile against itself.
 *   - **`reconciledAmountInr` carries forward.** The incoming row does not have
 *     it, so spreading alone would erase what a reconciliation proved and the
 *     next check would hunt for money already in the cost basis.
 *   - **Stale deltas are cleared.** A row this save did not touch has no
 *     `previousAmountInr`, or the last save's arrow lingers and reads as a
 *     change that just happened.
 */
export function mergeContributionRows(opts: {
  previous: ContributionRow[];
  incoming: ContributionRow[];
  /** Ledger baseline per key, for rows being added for the first time. */
  baselineFor: (key: string) => MergeBaseline;
}): MergeResult {
  const merged = new Map<string, ContributionRow>();
  for (const r of opts.previous) merged.set(r.key, r);

  const changed: string[] = [];
  const added: string[] = [];

  for (const r of opts.incoming) {
    const before = merged.get(r.key);
    const baseline = opts.baselineFor(r.key);
    if (!before) {
      added.push(r.key);
      merged.set(r.key, { ...r, ...baseline, previousAmountInr: null });
    } else if (before.amountInr !== r.amountInr || before.source !== r.source) {
      changed.push(r.key);
      merged.set(r.key, {
        ...r,
        // Captured NOW — the merge is about to overwrite it and nothing else
        // retains the superseded figure.
        previousAmountInr: before.amountInr,
        baselineCostBasisInr: before.baselineCostBasisInr ?? baseline.baselineCostBasisInr,
        baselineUnits: before.baselineUnits ?? baseline.baselineUnits,
        reconciledAmountInr: before.reconciledAmountInr ?? null,
      });
    }
  }

  const touched = new Set([...changed, ...added]);
  for (const [k, v] of merged) {
    if (!touched.has(k) && v.previousAmountInr != null) {
      merged.set(k, { ...v, previousAmountInr: null });
    }
  }

  const rows = [...merged.values()];
  return { rows, changed, added, totalInr: Math.round(totalOf(rows)) };
}

export interface CommittedThisMonth {
  /** Holding key → the part of this month's saved amount NOT yet visible in
   *  the ledger. What a weight calculation should add. */
  notYetInLedgerByKey: Map<string, number>;
  /** Everything saved for the month, landed or not. */
  totalCommittedInr: number;
  /**
   * Sleeve → everything committed to it this month, landed or not.
   *
   * 🔴 The FULL amount, deliberately — unlike `notYetInLedgerByKey`. Sleeve
   * targets are about where the MONTH ends up, and money already synced still
   * counts towards that. Only the fund-level WEIGHTS need the not-yet-visible
   * refinement, because those are read from the ledger.
   */
  committedBySleeve: Record<ContributionSleeve, number>;
  /** The part of it the ledger cannot yet see. */
  totalNotYetInLedgerInr: number;
}

/**
 * How much of this month's SAVED plan the ledger has not caught up with yet.
 *
 * 🔴 WHY THE CONTRIBUTION PLAN NEEDS THIS. The India and US splits are
 * cash-flow rebalancing: each fund's share is driven by how far BELOW its
 * target the ledger says it sits. Between saving a plan and the next sync, the
 * ledger has not moved — so a fund the user just put ₹80,000 into still looks
 * as underweight as before, and Recalculate cheerfully suggests topping it up
 * again. The engine was arithmetically right and practically wrong, because it
 * was answering with information the user had already superseded.
 *
 * 🔴 AND WHY IT IS NOT SIMPLY THE SAVED AMOUNT. Once the money HAS synced it is
 * already inside the holding's value, and adding it again would count the same
 * rupees twice — the identical trap that made the FIRE requirement fall at
 * double the true rate (rule 62). So each row is measured against the cost
 * basis captured when it was saved: whatever has already arrived is subtracted,
 * and only the remainder is reported.
 *
 * When a row cannot be measured (no baseline, or the holding is absent from the
 * ledger) the amount is treated as NOT yet visible. That errs toward showing a
 * fund as already funded, so the engine directs new money elsewhere — the safe
 * direction, since the user has just told us they invested it. The opposite
 * assumption would pile more into a fund they had already topped up.
 */
export function committedThisMonth(opts: {
  record: ContributionRecord | null;
  /** Current cost basis per holding key, from the ledger. */
  currentCostBasis: Map<string, number | null>;
}): CommittedThisMonth {
  const notYetInLedgerByKey = new Map<string, number>();
  const committedBySleeve: Record<ContributionSleeve, number> = { india: 0, us_etf: 0, us_stock: 0 };
  let totalCommittedInr = 0;
  let totalNotYetInLedgerInr = 0;

  for (const row of opts.record?.rows ?? []) {
    totalCommittedInr += row.amountInr;
    if (row.sleeve in committedBySleeve) committedBySleeve[row.sleeve] += row.amountInr;

    // Anything an earlier reconciliation already confirmed is, by definition,
    // in the ledger — only the delta above it can still be outstanding.
    const outstanding = Math.max(0, row.amountInr - (row.reconciledAmountInr ?? 0));
    if (outstanding <= 0) continue;

    const base = row.baselineCostBasisInr;
    const now = opts.currentCostBasis.get(row.key);

    const notVisible =
      base == null || now == null
        ? outstanding
        : Math.max(0, outstanding - Math.max(0, now - base));

    if (notVisible > 0) {
      notYetInLedgerByKey.set(row.key, (notYetInLedgerByKey.get(row.key) ?? 0) + notVisible);
      totalNotYetInLedgerInr += notVisible;
    }
  }

  return { notYetInLedgerByKey, committedBySleeve, totalCommittedInr, totalNotYetInLedgerInr };
}

// ── Planned vs actual: did the money you recorded actually go in? ────────────
//
// Merged in from `reconcileContribution.ts` (2026-08-31). Same concept, same
// purity, and it consumed nothing but this file's own types — a separate module
// for it was an import and a file for no gain (CLAUDE.md rule 58).
//
// Why COST BASIS and not market value: `invested_amount` moves only when money
// is actually put in, while `market_value` moves with NAV — so a fund can gain
// Rs 11,200 in value without a rupee being invested, and reconciling against it
// would confirm contributions that never happened.
//
// Why no CAS is needed: this asks "did the money land", which needs cost basis
// NOW against cost basis THEN, not acquisition dates. A CAS is still required
// for FIFO tax and ELSS per-instalment lock-in, and only for those.

// ─────────────────────────────────────────────────────────────────────────────
// Planned vs actual: did the money you recorded actually go in?
//
// PURE — no I/O. `now` is injected so this is deterministic and testable.
//
// ── Why COST BASIS and not market value ──────────────────────────────────
// Cost basis (`invested_amount`) moves only when money is actually put in.
// Market value moves with NAV, so a fund can gain ₹11,200 in value without a
// rupee being invested — reconciling against it would confirm contributions
// that never happened. This distinction is the whole basis of the check.
//
// ── Why this needs no CAS ────────────────────────────────────────────────
// Reconciliation asks "did the money land", which needs the cost basis NOW
// against the cost basis THEN. It does not need acquisition dates. A CAS is
// still required for FIFO tax and ELSS per-instalment lock-in (rule 39), and
// that is the only thing it is now required for.
//
// 🔒 Reads and compares. Writes nothing here; the caller persists the verdict.
// ─────────────────────────────────────────────────────────────────────────────



/** Absolute floor, and the proportional band above it. */
const TOLERANCE_FLOOR_INR = 1;
const TOLERANCE_PCT = 0.005;

export type RowVerdict =
  | 'matched'
  | 'short'
  | 'over'
  | 'no_movement'
  | 'redemption_suspected'
  | 'cannot_check';

export interface ReconcileRow {
  key: string;
  schemeName: string;
  /** Still outstanding: the row's amount less whatever is already confirmed. */
  plannedInr: number;
  /** The row's full amount, for display when part is already confirmed. */
  rowTotalInr: number;
  alreadyReconciledInr: number;
  baselineCostBasisInr: number | null;
  currentCostBasisInr: number | null;
  /** current − baseline. Null when either side is unknown. */
  actualInr: number | null;
  verdict: RowVerdict;
  note: string;
}

export interface ReconcileResult {
  month: string;
  rows: ReconcileRow[];
  plannedTotalInr: number;
  /** Sum of actuals that could be measured. Rows that could not are excluded. */
  actualTotalInr: number;
  counts: Record<RowVerdict, number>;
  /** True while the record is younger than the settlement lag. */
  tooEarly: boolean;
  daysSinceSaved: number;
  /**
   * Whether the month can honestly be called reconciled. False when any row is
   * unmeasurable — marking a month verified while part of it was never checked
   * is exactly the claim this feature exists to avoid making.
   */
  canMarkReconciled: boolean;
  summary: string;
}

function tolerance(planned: number): number {
  return Math.max(TOLERANCE_FLOOR_INR, Math.abs(planned) * TOLERANCE_PCT);
}

function judge(
  row: ContributionRow,
  outstanding: number,
  currentCostBasis: number | null,
): { verdict: RowVerdict; actual: number | null; note: string } {
  const base = row.baselineCostBasisInr;

  if (base == null || currentCostBasis == null) {
    return {
      verdict: 'cannot_check',
      actual: null,
      note:
        base == null
          ? 'No cost basis was recorded for this fund when the plan was saved, so there is nothing to compare against.'
          : 'This fund has no cost basis in the ledger now — import from INDmoney, then reconcile again.',
    };
  }

  const actual = currentCostBasis - base;
  const tol = tolerance(outstanding);

  // Nothing outstanding: every rupee of this row was confirmed by an earlier
  // reconciliation and the baseline was re-based then, so there is nothing left
  // to look for.
  if (outstanding <= 0) {
    return { verdict: 'matched', actual, note: 'Already confirmed by an earlier reconciliation.' };
  }

  // 🔴 A FALL in cost basis means units were sold. Netting that against a
  // contribution would let a redemption hide one, so it is called out instead
  // of being folded into a "short" verdict.
  if (actual < -tol) {
    return {
      verdict: 'redemption_suspected',
      actual,
      note: `Cost basis FELL by ${Math.round(Math.abs(actual)).toLocaleString('en-IN')} — units were likely sold. A contribution cannot be verified through a redemption; check this one by hand.`,
    };
  }

  if (Math.abs(actual) <= tol) {
    return {
      verdict: 'no_movement',
      actual,
      note: 'Cost basis has not moved, so this contribution does not appear to have gone in yet.',
    };
  }

  if (Math.abs(actual - outstanding) <= tol) {
    return { verdict: 'matched', actual, note: 'Cost basis rose by the planned amount.' };
  }

  if (actual < outstanding) {
    return {
      verdict: 'short',
      actual,
      note: `Cost basis rose by ${Math.round(actual).toLocaleString('en-IN')}, less than the ${Math.round(outstanding).toLocaleString('en-IN')} planned.`,
    };
  }

  return {
    verdict: 'over',
    actual,
    note: `Cost basis rose by ${Math.round(actual).toLocaleString('en-IN')}, more than the ${Math.round(outstanding).toLocaleString('en-IN')} planned — an existing SIP may also have run.`,
  };
}

export function reconcileContribution(opts: {
  record: ContributionRecord;
  /** Current cost basis per holding key, from the ledger. */
  currentCostBasis: Map<string, number | null>;
  now: Date;
}): ReconcileResult {
  const { record, currentCostBasis, now } = opts;

  const rows: ReconcileRow[] = record.rows.map((r) => {
    const current = currentCostBasis.has(r.key) ? currentCostBasis.get(r.key)! : null;
    const already = r.reconciledAmountInr ?? 0;
    const outstanding = r.amountInr - already;
    const { verdict, actual, note } = judge(r, outstanding, current);
    return {
      key: r.key,
      schemeName: r.schemeName,
      plannedInr: outstanding,
      rowTotalInr: r.amountInr,
      alreadyReconciledInr: already,
      baselineCostBasisInr: r.baselineCostBasisInr ?? null,
      currentCostBasisInr: current,
      actualInr: actual,
      verdict,
      note,
    };
  });

  const counts: Record<RowVerdict, number> = {
    matched: 0, short: 0, over: 0, no_movement: 0, redemption_suspected: 0, cannot_check: 0,
  };
  for (const r of rows) counts[r.verdict] += 1;

  // Same NaN trap as reconcileState: an unreadable date must not silently
  // resolve to "settled long enough ago". Treated as day 0 — inside the
  // settlement window, so nothing is claimed about whether the money landed.
  const recordSavedAtMs = Date.parse(record.savedAt);
  const daysSinceSaved = Number.isFinite(recordSavedAtMs)
    ? Math.floor((now.getTime() - recordSavedAtMs) / 86_400_000)
    : 0;
  const tooEarly = daysSinceSaved < SETTLEMENT_LAG_DAYS;

  const plannedTotalInr = rows.reduce((s, r) => s + r.plannedInr, 0);
  const actualTotalInr = rows.reduce((s, r) => s + (r.actualInr ?? 0), 0);

  const unresolved = counts.cannot_check + counts.no_movement + counts.redemption_suspected;
  const canMarkReconciled = rows.length > 0 && unresolved === 0;

  // 🔴 The settlement caveat only applies when something is actually MISSING.
  // Leading with "purchases take a few days to appear" while every row already
  // matched reads as doubt about a result that is not in doubt — a caveat
  // attached to the wrong outcome is just noise, and noise is what stops
  // warnings being read when they matter.
  const allMatched = counts.matched === rows.length && rows.length > 0;
  const summary = allMatched
    ? `All ${rows.length} funds match what you planned.`
    : tooEarly
      ? `Saved ${daysSinceSaved} day${daysSinceSaved === 1 ? '' : 's'} ago. Purchases take a few days to appear in INDmoney, so anything showing as missing may simply not have settled.`
      : `${counts.matched} of ${rows.length} match. ${rows.length - counts.matched} need a look.`;

  return {
    month: record.month,
    rows,
    plannedTotalInr,
    actualTotalInr,
    counts,
    tooEarly,
    daysSinceSaved,
    canMarkReconciled,
    summary,
  };
}
