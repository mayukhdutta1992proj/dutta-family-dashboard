// src/lib/investments/investmentStore.ts
// ─────────────────────────────────────────────────────────────────────────────
// EVERY Firestore read/write for the investments feature, in one module.
//
// Consolidated 2026-08-31 from five files — `fixedIncomeStore` (22 lines),
// `casReminderStore` (32), `indmoneySyncStore` (59), `accumulatedBalances` (73)
// and `monthlyContributionStore` (69). Each was a thin persistence wrapper
// around a pure module, and at that size the split was costing a file and an
// import without buying anything.
//
// 🔴 THE PURE/IMPURE BOUNDARY IS KEPT, and that is the point of merging HERE
// rather than folding each store into the module it serves. The pure logic —
// `fixedIncome.ts`, `casReminder.ts`, `indmoneySignal.ts`, `contributions.ts`,
// `goals.ts` — stays free of I/O and directly unit-testable. This file is the
// one place that touches the database. Reducing a file count must never cost
// that separation (CLAUDE.md rule 58).
//
// Two internal imports disappeared as a result: `accumulatedBalances` no longer
// imports `fixedIncomeStore`, and `monthlyContributionStore` no longer imports
// `accumulatedBalances` — they are now neighbours in the same file.
// ─────────────────────────────────────────────────────────────────────────────

import { getAdminDb, withFirestoreRetry } from '@/lib/firebaseAdmin';
import type { FixedIncomeEntry } from './fixedIncome';
import { summarise as summariseFixedIncome } from './fixedIncome';
import type { CasAction, CasReminderRecord } from './casReminder';
import type { SyncRecord } from './indmoneySignal';
import { Holding, currentValue } from './holdings';
import { memoWithTtl } from './marketData';
import { fetchNavSnapshot, navMap } from './navFeed';
import {
  DEFAULT_ASSUMED_RETURN_RATE,
  GOALS_CONFIG_2026_08_28,
  MonthlyContributionRecord,
  applyDeviation,
  elapsedPlanYears,
  monthlyDeviation,
  requiredMonthlyForExistingGoals,
  retirementDateIso,
} from './goals';

// ── Fixed income ledger (FD / RD / PPF / EPF) ───────────────────────────

// src/lib/investments/fixedIncomeStore.ts
// Firestore access for the fixed-income sleeve.
//
// Server-only (Admin SDK) — CLAUDE.md rule 1.
//
// Separated from the route so the goals route can read the same balance
// without importing another route module. Two routes reaching into each
// other's files is how a circular import gets built by accident.


export const FIXED_INCOME_COLLECTION = 'fixed_income_entries';

/** Oldest movement first, so a running balance can be shown down the table. */
export async function loadFixedIncomeEntries(): Promise<FixedIncomeEntry[]> {
  const db = getAdminDb();
  const snap = await withFirestoreRetry(() => db.collection(FIXED_INCOME_COLLECTION).get());
  return snap.docs
    .map((d) => d.data() as FixedIncomeEntry)
    .sort((a, b) => (a.date === b.date ? a.createdAt - b.createdAt : a.date.localeCompare(b.date)));
}

// ── CAS upload reminder ─────────────────────────────────────────────────

// src/lib/investments/casReminderStore.ts
// Firestore access for the CAS reminder cadence.
//
// Server-only (Admin SDK) — CLAUDE.md rule 1.
//
// 🔒 Stores a timestamp and an action word. Never a filename, never a
// password, never anything read out of the statement.


const CAS_REMINDER_DOC = 'investment_sync/cas_reminder';

export async function loadCasReminder(): Promise<CasReminderRecord | null> {
  try {
    const db = getAdminDb();
    const snap = await withFirestoreRetry(() => db.doc(CAS_REMINDER_DOC).get());
    if (!snap.exists) return null;
    const d = snap.data() as Partial<CasReminderRecord> | undefined;
    if (!d || typeof d.at !== 'number') return null;
    return { at: d.at, action: (d.action as CasAction) ?? 'dismissed' };
  } catch {
    // Unreadable is not "never asked" — but the prompt showing once too often
    // is a far smaller harm than it never showing at all, so null it is.
    return null;
  }
}

export async function saveCasReminder(action: CasAction): Promise<void> {
  const db = getAdminDb();
  await withFirestoreRetry(() => db.doc(CAS_REMINDER_DOC).set({ at: Date.now(), action }));
}

// ── INDmoney sync outcome ───────────────────────────────────────────────

// src/lib/investments/indmoneySyncStore.ts
// ─────────────────────────────────────────────────────────────────────────────
// Persists the outcome of the last INDmoney import.
//
// Server-only (Admin SDK) — CLAUDE.md rule 1.
//
// Why persist it at all: the status light has to survive a page reload and a
// cold start. Holding it only in React state meant the page could show nothing
// at all about a sync that had failed minutes earlier.
//
// 🔒 Stores COUNTS and an error string, never holdings data and never a token.
// ─────────────────────────────────────────────────────────────────────────────


const INDMONEY_SYNC_DOC = 'investment_sync/indmoney';

/** Firestore rejects `undefined`; an absent error must be stored as null. */
export async function saveSyncRecord(record: SyncRecord): Promise<void> {
  const db = getAdminDb();
  await withFirestoreRetry(() =>
    db.doc(INDMONEY_SYNC_DOC).set({
      at: record.at,
      ok: record.ok,
      found: record.found,
      imported: record.imported,
      schemes: record.schemes,
      needsReview: record.needsReview,
      error: record.error ?? null,
    }),
  );
}

/**
 * Returns null when there is no record OR when Firestore cannot be read.
 * The caller renders that as amber ("nothing to judge"), never as a failure —
 * an unreadable store is not a failed sync.
 */
export async function loadSyncRecord(): Promise<SyncRecord | null> {
  try {
    const db = getAdminDb();
    const snap = await withFirestoreRetry(() => db.doc(INDMONEY_SYNC_DOC).get());
    if (!snap.exists) return null;
    const d = snap.data() as Partial<SyncRecord> | undefined;
    if (!d || typeof d.at !== 'number') return null;
    return {
      at: d.at,
      ok: d.ok ?? false,
      found: d.found ?? 0,
      imported: d.imported ?? 0,
      schemes: d.schemes ?? 0,
      needsReview: d.needsReview ?? 0,
      error: d.error ?? null,
    };
  } catch {
    return null;
  }
}

// ── The holdings ledger ─────────────────────────────────────────────────────

/**
 * The whole `investment_holdings` collection, read once and shared.
 *
 * 🔴 It was being read by FOUR separate call sites — the contributions route,
 * the reconcile route, us-allocation, and `loadAccumulatedBalances` below —
 * plus the holdings route's own read. A single `/investments/goals` page load
 * hit the collection at least twice.
 *
 * 🔴 THE TTL IS SHORT AND WRITES INVALIDATE EXPLICITLY. Unlike the AMFI NAV
 * table, this data CHANGES when the user acts: an INDmoney import, an HDFC Sky
 * sync or a manual edit all rewrite it, and showing a stale portfolio straight
 * after an import would be a worse bug than the duplicate reads this removes.
 * So: 30 seconds — enough to collapse the parallel burst a single page fires,
 * far too short to outlive a user's attention — AND every writer calls
 * `invalidateHoldingsLedger()`. The TTL is the backstop, not the mechanism.
 *
 * This collection is family-wide, not per-user, so one process-level cache is
 * correct here; it would NOT be for anything user-scoped.
 */
const HOLDINGS_CACHE_TTL_MS = 30 * 1000;

const loadHoldingsLedgerMemo = memoWithTtl(HOLDINGS_CACHE_TTL_MS, async (): Promise<Holding[]> => {
  const db = getAdminDb();
  const snap = await withFirestoreRetry(() => db.collection('investment_holdings').get());
  return snap.docs.map((d) => d.data() as Holding);
});

export async function loadHoldingsLedger(): Promise<Holding[]> {
  // A COPY, deliberately. The memo freezes what it caches, so returning it
  // directly would make a perfectly reasonable `.sort()` in a consumer throw at
  // runtime. Copying 38 references is free next to the Firestore read this
  // avoids, and it keeps the shared cache genuinely immutable.
  return [...(await loadHoldingsLedgerMemo())];
}

/** MUST be called by every writer to `investment_holdings`. */
export function invalidateHoldingsLedger(): void {
  loadHoldingsLedgerMemo.clear();
  // Balances are DERIVED from the ledger, so a stale balance outlives a stale
  // ledger unless both are dropped together.
  balancesMemo.clear();
}

// ── Already-accumulated balances ────────────────────────────────────────

// src/lib/investments/accumulatedBalances.ts
//
// What is ALREADY accumulated — the market portfolio and the fixed-income
// ledger — loaded once, in one place.
//
// 🔴 THIS EXISTS BECAUSE THE SAME FIGURE WAS COMPUTED IN TWO ROUTES AND THEY
// DISAGREED. `/api/investments/goals` netted the market portfolio against the
// FIRE requirement; `/api/investments/goals/monthly` did not, and the Goals page
// shows BOTH — so it displayed ₹3,16,582 and ₹2,79,921 as the required monthly
// contribution, on the same screen, for the same thing. Two numbers that should
// be identical disagreeing is worse than either being wrong alone: it gives the
// reader no way to know which to act on.
//
// Any future consumer of "how much is already saved" must call this rather than
// re-deriving it.
//
// 🔒 Reads only.


export interface AccumulatedBalances {
  /** Mutual funds, equities, SGB and US stocks, at today's value. */
  marketPortfolioToday: number;
  /** FD/RD/PPF/EPF ledger balance. Zero when nothing is recorded. */
  fixedIncomeToday: number;
  /** False when the read FAILED — distinct from a genuine zero (rule 36). */
  marketIsLive: boolean;
  fixedIncomeIsLive: boolean;
}

/**
 * Both legs, valued exactly as the Holdings page values them.
 *
 * A failed read yields zero WITH its `*IsLive` flag false, so a caller can say
 * the figure is incomplete rather than presenting a substituted number as fact.
 * An empty ledger yields zero with the flag TRUE — that is a real answer.
 */
/**
 * 🔴 MEMOISED, AND THAT IS LOAD-BEARING — not just a performance tweak.
 *
 * One Goals page load fires `/api/investments/goals` and
 * `/api/investments/goals/monthly` concurrently, and BOTH need this. Read
 * independently, one of them can fail its NAV fetch while the other succeeds —
 * and the failing side then computes the requirement as though the market
 * portfolio were ZERO. That is exactly what happened: ₹2,84,946 in the month
 * tracker beside ₹2,48,194 in the goals table, the ₹36,752 difference being
 * precisely the SIP that the unread ₹34.9L portfolio would have covered.
 *
 * The two figures disagreeing on screen is the §66 failure this file's own
 * header warns about; sharing one read removes the opportunity. Invalidated
 * together with the holdings ledger, since it is derived from it.
 */
const balancesMemo = memoWithTtl(HOLDINGS_CACHE_TTL_MS, async (): Promise<AccumulatedBalances> => {
  let marketPortfolioToday = 0;
  let marketIsLive = false;

  // 🔴 RETRIED, BECAUSE ONE FAILURE HERE PRODUCES A CONFIDENTLY WRONG NUMBER.
  // A failed market read nets ₹0 off the FIRE corpus, so the required monthly
  // comes out ~₹36,752 too HIGH — a plausible figure with nothing to mark it as
  // broken. The first read after a cold start loses the 1.5MB AMFI NAV fetch
  // often enough to matter, and it is retried rather than accepted because the
  // caller has no way to tell an overstated requirement from a real one.
  // Reads only, so a retry is always safe (rule 36 — never retry a write).
  for (let attempt = 0; attempt < 3 && !marketIsLive; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 250 * attempt));
    try {
      const ledger = await loadHoldingsLedger();
      if (ledger.length === 0) {
        marketPortfolioToday = 0;
      } else {
        const navs = navMap(await fetchNavSnapshot());
        marketPortfolioToday = ledger.reduce((sum, h) => sum + (currentValue(h, navs) ?? 0), 0);
      }
      marketIsLive = true;
    } catch {
      marketPortfolioToday = 0;
      marketIsLive = false;
    }
  }

  let fixedIncomeToday = 0;
  let fixedIncomeIsLive = false;
  for (let attempt = 0; attempt < 3 && !fixedIncomeIsLive; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 250 * attempt));
    try {
      const entries = await loadFixedIncomeEntries();
      fixedIncomeToday = entries.length > 0 ? summariseFixedIncome(entries).balance : 0;
      fixedIncomeIsLive = true;
    } catch {
      fixedIncomeToday = 0;
      fixedIncomeIsLive = false;
    }
  }

  return { marketPortfolioToday, fixedIncomeToday, marketIsLive, fixedIncomeIsLive };
});

export async function loadAccumulatedBalances(): Promise<AccumulatedBalances> {
  // A failed read must NOT be cached for 30 seconds — that would pin a wrong,
  // overstated requirement across the whole page load and every retry within
  // it. Only a complete read is worth sharing.
  const balances = await balancesMemo();
  if (!balances.marketIsLive || !balances.fixedIncomeIsLive) balancesMemo.clear();
  return { ...balances };
}

// ── The month's actual contribution ─────────────────────────────────────

// src/lib/investments/monthlyContributionStore.ts
//
// Writes the "what did I actually invest this month" record that drives the
// FIRE-horizon drift on the Goals page.
//
// 🔴 EXTRACTED SO SAVING A PLAN RECORDS THE MONTH TOO. The Goals page had a
// "Record this month" button that logged a single total, while Investment
// Horizon's "Save this month" already stored `monthlyAmountInr` — the very same
// figure. Two buttons, two collections, one fact, and nothing kept them in step:
// a user who saved their plan but forgot to press Record would see their FIRE
// date drift as though they had invested nothing that month.
//
// One action now produces both records.
//
// 🔒 Records only. No transaction path (rule 23).


export const MONTHLY_RECORDS_COLLECTION = 'investment_monthly_contributions';

/** Matches the rest of the app: 0-indexed month, joined with an underscore. */
export function monthlyRecordId(year: number, month: number): string {
  return `${year}_${month}`;
}

/** A monthly record's 0-indexed month as the `YYYY-MM` key the contribution
 *  ledger uses. The two collections disagree on month indexing; convert once,
 *  here, rather than at every comparison site. */
function monthlyRecordToMonthKey(r: { year: number; month: number }): string {
  return `${r.year}-${String(r.month + 1).padStart(2, '0')}`;
}

export async function loadMonthlyRecords(): Promise<MonthlyContributionRecord[]> {
  const db = getAdminDb();
  const snap = await withFirestoreRetry(() => db.collection(MONTHLY_RECORDS_COLLECTION).get());
  return snap.docs.map((d) => d.data() as MonthlyContributionRecord);
}

export interface RequiredMonthly {
  /** Solved from the live balances over the REMAINING horizon. */
  baselineInr: number;
  /** 🔴 THE displayed requirement, everywhere. Equal to `baselineInr` now that
   *  typed amounts are never credited (rule 62); kept distinct so a future
   *  adjustment has an obvious home. */
  adjustedInr: number;
  reductionInr: number;
  /** Reported for the readout only — never credited against the requirement. */
  cumulativeSurplusInr: number;
  cumulativeDeviationInr: number;
  /** The plan's full length, e.g. 15. Used for the drift comparison. */
  baselineFireYears: number;
  effectiveFireYears: number;
  /** Years served since the plan started, from the calendar. */
  elapsedYears: number;
  /** Years still to run — what the requirement is solved over. */
  remainingYears: number;
  /** The fixed retirement date the plan is anchored to. */
  retirementDate: string;
  rawShiftMonths: number;
  monthsRecorded: number;
  balancesAreLive: boolean;
  recordsError: string | null;
}

/**
 * THE required monthly contribution — the single owner (rule 58).
 *
 * This exists because "required per month" is rendered on the Goals page in two
 * places (the month tracker and the four-goals table) and stamped onto every
 * monthly record. Computing it in three places is exactly how ₹3,16,582 and
 * ₹2,79,921 once appeared on one screen under the same label (§66). Every
 * consumer calls this; none re-derives it.
 *
 * @param excludeMonthId  the record being written, so an upsert measures its
 *   own deviation against a requirement that does not already contain it.
 */
export async function loadRequiredMonthly(opts?: {
  assumedReturnRate?: number;
  excludeMonthId?: string;
}): Promise<RequiredMonthly> {
  const rate = opts?.assumedReturnRate ?? DEFAULT_ASSUMED_RETURN_RATE;
  const balances = await loadAccumulatedBalances();

  // 🔴 ELAPSED TIME COMES FROM THE CALENDAR, not from how many months happen to
  // have been recorded. A user who records nothing is not thereby frozen at
  // fifteen years to go — the clock runs whether or not they press Save.
  const elapsedYears = elapsedPlanYears(GOALS_CONFIG_2026_08_28);

  const baselineInr = requiredMonthlyForExistingGoals(
    GOALS_CONFIG_2026_08_28,
    rate,
    { marketPortfolioToday: balances.marketPortfolioToday, fixedIncomeToday: balances.fixedIncomeToday },
    elapsedYears,
  );
  const baselineFireYears = GOALS_CONFIG_2026_08_28.fire.yearsToRetirement;

  let records: MonthlyContributionRecord[] = [];
  let recordsError: string | null = null;
  try {
    records = await loadMonthlyRecords();
  } catch {
    // Rule 36: an unreadable history is NOT an empty one. Fall back to the
    // baseline — never to a reduced figure derived from a failed read, which
    // would quietly under-state what the user must invest.
    recordsError = 'Could not load your recorded months right now.';
  }
  if (opts?.excludeMonthId) records = records.filter((r) => r.id !== opts.excludeMonthId);

  const cumulativeDeviationInr = records.reduce((sum, r) => sum + (r.deviation ?? 0), 0);

  // 🔴 FIRE IS COMPUTED FROM THE SYNCED LEDGER ALONE (user, 2026-09-04).
  //
  // The amounts typed on the Investment Horizon page are an INTENTION. They are
  // kept as a plan and as a record, but they must never move a FIRE figure —
  // only holdings actually synced from INDmoney (plus the fixed-income ledger)
  // may do that. So the surplus is REPORTED below but credited as zero.
  //
  // This also deletes a whole failure mode. Previously a surplus lowered the
  // requirement twice: once as a recorded deviation, and again once the money
  // synced into `investment_holdings` and raised the balances. The guard for
  // that was reconciliation status, which left a wrong window open between
  // syncing and reconciling (-Rs 1,070/month on a Rs 1,01,410 surplus). With
  // the credit gone the window cannot exist: the requirement falls when, and
  // only when, the money is actually visible in the ledger.
  //
  // Being ahead of plan still lowers the requirement — just by the sync that
  // follows, not by what was typed (rule 60's outcome, reached honestly).
  const cumulativeSurplusInr = records.reduce((sum, r) => sum + Math.max(0, r.deviation ?? 0), 0);

  const effect = applyDeviation({
    baselineYears: baselineFireYears,
    cumulativeDeviation: cumulativeDeviationInr,
    requiredMonthly: baselineInr,
    annualReturnRate: rate,
    // Never credited — see above. Passed explicitly rather than omitted, so
    // the default (which DOES credit) can't be reintroduced by accident.
    cumulativeSurplus: 0,
    elapsedMonths: elapsedYears * 12,
  });

  return {
    baselineInr,
    adjustedInr: effect.adjustedRequiredMonthly,
    reductionInr: effect.requiredMonthlyReduction,
    cumulativeSurplusInr: effect.cumulativeSurplus,
    cumulativeDeviationInr,
    baselineFireYears,
    elapsedYears,
    retirementDate: retirementDateIso(GOALS_CONFIG_2026_08_28),
    effectiveFireYears: effect.effectiveFireYears,
    remainingYears: effect.remainingYears,
    rawShiftMonths: effect.rawShiftMonths,
    monthsRecorded: records.length,
    balancesAreLive: balances.marketIsLive && balances.fixedIncomeIsLive,
    recordsError,
  };
}

/**
 * Records (or updates) one month's actual contribution.
 *
 * `requiredAmount` is recomputed here from the SAME inputs the Goals page uses
 * — `loadAccumulatedBalances()` plus the goals config — so a record can never
 * be stamped against a requirement the page never showed.
 */
export async function upsertMonthlyContribution(opts: {
  year: number;
  month: number;
  actualAmount: number;
  assumedReturnRate: number;
}): Promise<MonthlyContributionRecord> {
  const id = monthlyRecordId(opts.year, opts.month);

  // 🔴 THE SAME FIGURE THE PAGE DISPLAYED — the surplus-adjusted one, not the
  // raw baseline. Stamping the baseline while the page showed a reduced number
  // would make the recorded deviation disagree with the Gap the user was
  // looking at when they pressed Save.
  //
  // `excludeMonthId` keeps this month out of its own requirement: without it a
  // re-save would measure the month's deviation against a requirement that had
  // already been reduced by that same month's surplus.
  const required = await loadRequiredMonthly({
    assumedReturnRate: opts.assumedReturnRate,
    excludeMonthId: id,
  });
  const requiredAmount = required.adjustedInr;

  const record: MonthlyContributionRecord = {
    id,
    year: opts.year,
    month: opts.month,
    actualAmount: opts.actualAmount,
    requiredAmount,
    deviation: monthlyDeviation(requiredAmount, opts.actualAmount),
    createdAt: Date.now(),
  };

  const db = getAdminDb();
  await withFirestoreRetry(() => db.collection(MONTHLY_RECORDS_COLLECTION).doc(record.id).set(record));
  return record;
}

// ── Daily value snapshots ───────────────────────────────────────────────────

export const VALUE_SNAPSHOTS_COLLECTION = 'investment_value_snapshots';

export interface ValueSnapshot {
  /** `YYYY-MM-DD`, and also the document id. */
  date: string;
  /** Holding key → its market value on that date. */
  values: Record<string, number>;
  /**
   * Holding key → its unit count on that date.
   *
   * 🔴 WITHOUT THIS, VALUE AND PERFORMANCE ARE INDISTINGUISHABLE. Value is
   * `units × price`, so a change in it can mean the fund moved OR the user
   * bought — and reporting the two as one number showed a ₹1,100 contribution
   * as a ₹1,100 green gain. Units are what let `splitValueChange()` separate
   * them. Optional on read: marks written before this field existed have none,
   * and the caller must degrade rather than assume zero (which would report an
   * entire holding as newly bought).
   */
  units?: Record<string, number>;
  totalInr: number;
  savedAt: number;
}

/**
 * The most recent snapshot STRICTLY BEFORE `today`, or null when there isn't
 * one yet.
 *
 * 🔴 THIS EXISTS BECAUSE NOTHING ELSE RECORDS YESTERDAY. AMFI publishes a bulk
 * file of TODAY's NAVs only, and INDmoney's payload carries a current price and
 * no history — so "is this holding up or down" has no source in the data the app
 * already fetches. Rather than call a per-scheme history API for every holding
 * on every page load, the app keeps its own daily mark.
 *
 * Deliberately NOT "yesterday": if the app was not opened yesterday there is no
 * mark for it, and inventing one would be a guessed price. The caller shows the
 * baseline's real date, so a two-day-old comparison says so.
 */
export async function loadPreviousValueSnapshot(today: string): Promise<ValueSnapshot | null> {
  try {
    const db = getAdminDb();
    const snap = await withFirestoreRetry(() =>
      db
        .collection(VALUE_SNAPSHOTS_COLLECTION)
        .where('date', '<', today)
        .orderBy('date', 'desc')
        .limit(1)
        .get(),
    );
    return snap.empty ? null : (snap.docs[0].data() as ValueSnapshot);
  } catch {
    // No baseline is a real state the caller renders as "no change shown".
    // Never fabricate one — a wrong baseline produces a wrong gain/loss.
    return null;
  }
}

/**
 * Records today's mark, once. Uses `create()`, which FAILS if the document
 * already exists — so the first read of the day writes it and every later read
 * is a no-op, with no read-then-write race between concurrent requests.
 *
 * Best-effort by design: this is a convenience baseline, and failing to store
 * it must never break the holdings page.
 */
export async function recordValueSnapshot(
  today: string,
  values: Record<string, number>,
  units: Record<string, number>,
  totalInr: number,
): Promise<void> {
  try {
    const db = getAdminDb();
    await db
      .collection(VALUE_SNAPSHOTS_COLLECTION)
      .doc(today)
      .create({ date: today, values, units, totalInr, savedAt: Date.now() } satisfies ValueSnapshot);
  } catch {
    // Already written today, or unwritable. Either way there is nothing to do.
  }
}
