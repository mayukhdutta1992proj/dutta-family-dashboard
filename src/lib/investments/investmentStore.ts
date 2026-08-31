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
  GOALS_CONFIG_2026_08_28,
  MonthlyContributionRecord,
  monthlyDeviation,
  requiredMonthlyForExistingGoals,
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
export async function loadAccumulatedBalances(): Promise<AccumulatedBalances> {
  let marketPortfolioToday = 0;
  let marketIsLive = false;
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

  let fixedIncomeToday = 0;
  let fixedIncomeIsLive = false;
  try {
    const entries = await loadFixedIncomeEntries();
    fixedIncomeToday = entries.length > 0 ? summariseFixedIncome(entries).balance : 0;
    fixedIncomeIsLive = true;
  } catch {
    fixedIncomeToday = 0;
    fixedIncomeIsLive = false;
  }

  return { marketPortfolioToday, fixedIncomeToday, marketIsLive, fixedIncomeIsLive };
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
  const balances = await loadAccumulatedBalances();
  const requiredAmount = requiredMonthlyForExistingGoals(
    GOALS_CONFIG_2026_08_28,
    opts.assumedReturnRate,
    {
      marketPortfolioToday: balances.marketPortfolioToday,
      fixedIncomeToday: balances.fixedIncomeToday,
    },
  );

  const record: MonthlyContributionRecord = {
    id: monthlyRecordId(opts.year, opts.month),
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
