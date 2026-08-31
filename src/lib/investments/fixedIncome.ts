// src/lib/investments/fixedIncome.ts
// ─────────────────────────────────────────────────────────────────────────────
// The fixed-income sleeve — FD, RD, PPF, EPF, gratuity.
//
// PURE — no I/O. Directly unit-testable, same discipline as goals.ts.
//
// ── Why a deposit/withdrawal LEDGER and not a single number ──────────────
// The plan originally called for "one field, one yield" — a single manually
// maintained figure. The user asked instead for two columns, deposit and
// withdrawal, with the total falling when money is taken out. That is the
// better design for a reason worth writing down: a single overwritten number
// has no history, so there is no way to tell a ₹5L withdrawal from a ₹5L
// typo. A ledger of movements makes the balance DERIVED and auditable, which
// is the same discipline the holdings ledger already follows.
//
// ── Interest accrues automatically (user's decision, 2026-08-29) ─────────
// Each movement compounds from ITS OWN date at 6%, so the balance is what the
// sleeve is worth today rather than what was paid into it. This is right for
// FD/PPF/EPF, where money genuinely compounds from the day it goes in — and a
// single "total × one rate" cannot express it once deposits land at different
// times.
//
// The accrued part stays VISIBLY DERIVED. `contributed` (cash that moved) and
// `accruedInterest` (computed) are both reported alongside `balance`, so the
// observed and the calculated never fuse into one unexplainable number. That
// is the provenance.ts rule holding even though the figures are now combined.
//
// ⚠️ THE DOUBLE-COUNT TRAP: because interest is now automatic, a real interest
// credit must NOT also be entered as a deposit. Doing so counts it twice — once
// as contributed cash and again as accrual on top. The UI says this explicitly.
//
// 🔒 Records only. Nothing here moves money — a "withdrawal" is a note that a
// withdrawal happened elsewhere. See CLAUDE.md rule 23.
// ─────────────────────────────────────────────────────────────────────────────

export type FixedIncomeKind = 'deposit' | 'withdrawal';

/**
 * Instrument types this sleeve covers. Free-text would fragment the same
 * instrument across spellings, which then breaks any per-type breakdown.
 */
export const FIXED_INCOME_TYPES = ['FD', 'RD', 'PPF', 'EPF', 'NPS', 'Gratuity', 'Other'] as const;
export type FixedIncomeType = (typeof FIXED_INCOME_TYPES)[number];

export interface FixedIncomeEntry {
  id: string;
  /** ISO date (YYYY-MM-DD) the movement happened. */
  date: string;
  instrument: FixedIncomeType;
  /** Optional free-text, e.g. "HDFC FD 5yr" — for the user's own recall. */
  label: string;
  kind: FixedIncomeKind;
  /** Always POSITIVE. Direction is carried by `kind`, never by the sign. */
  amount: number;
  createdAt: number;
}

/**
 * The user's stated assumption: 6% a year from this sleeve.
 *
 * Supersedes the 6.5% previously hardcoded in GOALS_CONFIG — see the note
 * there. Kept as a named constant so the FIRE projection and this page can
 * never drift apart.
 */
export const FIXED_INCOME_GROWTH_RATE = 0.06;

export interface FixedIncomeSummary {
  totalDeposited: number;
  totalWithdrawn: number;
  /**
   * Deposits less withdrawals — cash movements only, no interest.
   *
   * Deliberately KEPT alongside the accrued balance rather than replaced by
   * it. This is the ACTUAL: the money that demonstrably moved. `balance`
   * below is contributed + a computed figure, and the two must stay
   * separable or the sleeve stops being auditable.
   */
  contributed: number;
  /**
   * Interest earned to date, COMPUTED by compounding each movement from its
   * own date at FIXED_INCOME_GROWTH_RATE. Never observed, always derived.
   */
  accruedInterest: number;
  /** contributed + accruedInterest. What the sleeve is worth today. */
  balance: number;
  entryCount: number;
  byInstrument: { instrument: FixedIncomeType; balance: number }[];
  /** True when withdrawals exceed the accrued balance, which cannot be right. */
  overdrawn: boolean;
  /** The date interest was accrued to — always "today" in practice. */
  accruedTo: string;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Fractional years between two ISO dates, counted by CALENDAR anniversary.
 *
 * Never negative — a movement dated in the future has earned nothing yet, and
 * letting it compound backwards would SHRINK the balance for a post-dated
 * entry.
 *
 * Deliberately not `days / 365.2425`. That average-length year does not land
 * on real anniversaries: 2025-08-29 → 2026-08-29 is 365 actual days, which
 * scores 0.9993 years and pays ₹59,959 on ₹10L instead of ₹60,000. A ₹41 gap
 * looks trivial until it is the reason a balance doesn't tie out to a bank
 * statement. Counting whole anniversaries and then pro-rating only the
 * remaining stub makes an exact year exactly 1.
 */
export function yearsBetween(fromIso: string, toIso: string): number {
  const from = new Date(`${fromIso}T00:00:00Z`);
  const to = new Date(`${toIso}T00:00:00Z`);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return 0;
  if (to <= from) return 0;

  const anniversaryIn = (year: number) =>
    new Date(Date.UTC(year, from.getUTCMonth(), from.getUTCDate()));

  let whole = to.getUTCFullYear() - from.getUTCFullYear();
  let last = anniversaryIn(from.getUTCFullYear() + whole);
  if (last > to) {
    whole -= 1;
    last = anniversaryIn(from.getUTCFullYear() + whole);
  }

  const next = anniversaryIn(from.getUTCFullYear() + whole + 1);
  const span = next.getTime() - last.getTime();
  const stub = span > 0 ? (to.getTime() - last.getTime()) / span : 0;
  return whole + stub;
}

/**
 * The sleeve's value on a given date, with interest accrued.
 *
 * Each movement compounds from ITS OWN date — which is what actually happens
 * in an FD or PPF, and is why a single "total + one growth rate" cannot be
 * right once money goes in at different times. A withdrawal removes both the
 * cash and the interest it would have gone on to earn, so it is compounded
 * forward too and subtracted.
 *
 *   balance(d) = Σ ±amount × (1 + rate) ^ years(entry.date → d)
 */
export function balanceAsOf(
  entries: FixedIncomeEntry[],
  asOfIso: string,
  rate: number = FIXED_INCOME_GROWTH_RATE,
): number {
  let total = 0;
  for (const e of entries) {
    if (e.date > asOfIso) continue; // hasn't happened yet as at this date
    const signed = e.kind === 'deposit' ? e.amount : -e.amount;
    total += signed * Math.pow(1 + rate, yearsBetween(e.date, asOfIso));
  }
  return total;
}

/**
 * Each entry with the sleeve's accrued balance as at that entry's own date.
 *
 * Computed HERE, on the server, rather than in the table that displays it.
 * The page originally recomputed this client-side and drifted ₹87 from the
 * headline, because it still used an average-length year while this module had
 * moved to calendar anniversaries. Two implementations of one financial
 * calculation will always diverge eventually; a running column that doesn't
 * tie to the total above it is worse than no column.
 */
export function withRunningBalance(
  entries: FixedIncomeEntry[],
  rate: number = FIXED_INCOME_GROWTH_RATE,
): (FixedIncomeEntry & { balanceAfter: number })[] {
  return entries.map((e, i) => ({
    ...e,
    balanceAfter: round2(balanceAsOf(entries.slice(0, i + 1), e.date, rate)),
  }));
}

export function summarise(
  entries: FixedIncomeEntry[],
  asOfIso: string = new Date().toISOString().slice(0, 10),
  rate: number = FIXED_INCOME_GROWTH_RATE,
): FixedIncomeSummary {
  let totalDeposited = 0;
  let totalWithdrawn = 0;
  const per = new Map<FixedIncomeType, number>();

  for (const e of entries) {
    if (e.kind === 'deposit') totalDeposited += e.amount;
    else totalWithdrawn += e.amount;

    // Per-instrument balances accrue too, so the breakdown adds up to the
    // headline. Showing accrued at the top and contributed underneath would
    // make the parts not sum to the whole.
    const signed = e.kind === 'deposit' ? e.amount : -e.amount;
    const grown = signed * Math.pow(1 + rate, yearsBetween(e.date, asOfIso));
    per.set(e.instrument, (per.get(e.instrument) ?? 0) + grown);
  }

  const contributed = totalDeposited - totalWithdrawn;
  const balance = balanceAsOf(entries, asOfIso, rate);

  return {
    totalDeposited: round2(totalDeposited),
    totalWithdrawn: round2(totalWithdrawn),
    contributed: round2(contributed),
    accruedInterest: round2(balance - contributed),
    balance: round2(balance),
    entryCount: entries.length,
    byInstrument: [...per.entries()]
      .map(([instrument, bal]) => ({ instrument, balance: round2(bal) }))
      .filter((x) => Math.abs(x.balance) > 0.005)
      .sort((a, b) => b.balance - a.balance),
    // Surfaced rather than clamped. A negative balance means the record is
    // wrong, and silently flooring it at zero would hide the mistake while
    // quietly misstating the FIRE projection.
    overdrawn: balance < 0,
    accruedTo: asOfIso,
  };
}

/** Compound the sleeve forward at its own rate. Used by the FIRE projection. */
export function projectForward(
  balance: number,
  years: number,
  rate: number = FIXED_INCOME_GROWTH_RATE,
): number {
  if (years <= 0) return balance;
  return balance * Math.pow(1 + rate, years);
}

export class FixedIncomeError extends Error {}

/**
 * Validates one incoming movement.
 *
 * `balanceBefore` is required for a withdrawal so we can refuse to take out
 * more than the sleeve holds — an error worth catching at entry, since it
 * would otherwise flow straight into the FIRE corpus as a negative.
 */
export function validateEntry(
  input: Partial<FixedIncomeEntry>,
  balanceBefore: number,
): { date: string; instrument: FixedIncomeType; label: string; kind: FixedIncomeKind; amount: number } {
  const kind = input.kind;
  if (kind !== 'deposit' && kind !== 'withdrawal') {
    throw new FixedIncomeError('Each row must be either a deposit or a withdrawal.');
  }

  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new FixedIncomeError('Enter an amount greater than zero.');
  }

  const instrument = (input.instrument ?? 'FD') as FixedIncomeType;
  if (!FIXED_INCOME_TYPES.includes(instrument)) {
    throw new FixedIncomeError(`"${instrument}" is not one of the supported instruments.`);
  }

  const date = (input.date ?? '').trim() || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new FixedIncomeError('Date must be YYYY-MM-DD.');
  }

  if (kind === 'withdrawal' && amount > balanceBefore + 0.005) {
    throw new FixedIncomeError(
      `That withdrawal is larger than the balance. This sleeve holds ₹${Math.round(balanceBefore).toLocaleString('en-IN')}.`,
    );
  }

  return { date, instrument, label: (input.label ?? '').trim().slice(0, 80), kind, amount: round2(amount) };
}
