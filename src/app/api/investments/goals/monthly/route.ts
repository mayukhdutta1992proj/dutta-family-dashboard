// src/app/api/investments/goals/monthly/route.ts
// Tracks what was ACTUALLY invested each month against a fixed required
// amount, and automatically shifts the FIRE horizon to absorb the
// difference — in WHOLE MONTHS only, so a small gap never jitters the date.
// See the design note atop src/lib/investments/goals.ts for the full model.
//
// GET  ?year=&month=              — this month's record + current horizon
// POST {year,month,actualAmount}  — record (or update) this month's investment
//
// 🔒 Suggestion/record only — no transaction path. See CLAUDE.md rule 23.

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb, withFirestoreRetry } from '@/lib/firebaseAdmin';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import { loadAccumulatedBalances } from '@/lib/investments/investmentStore';
import { upsertMonthlyContribution } from '@/lib/investments/investmentStore';
import {
  GOALS_CONFIG_2026_08_28,
  MonthlyContributionRecord,
  computeEffectiveFireYears,
  computeShortfall,
  monthlyDeviation,
  rawShiftMonths,
  requiredMonthlyForExistingGoals,
} from '@/lib/investments/goals';

const RECORDS_COLLECTION = 'investment_monthly_contributions';
const ASSUMED_RETURN_RATE = 0.11;

async function guard(request: NextRequest) {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }
  return null;
}

function recordId(year: number, month: number): string {
  return `${year}_${month}`;
}

/**
 * Cumulative deviation is DERIVED by summing every record, not maintained as
 * a stored running total. That removes a whole class of bug: no fold flags,
 * no double-counting, and editing a past month simply changes the sum. The
 * record count here is one row per month, so summing them is cheap.
 */
async function loadAllRecords(): Promise<MonthlyContributionRecord[]> {
  const db = getAdminDb();
  const snap = await withFirestoreRetry(() => db.collection(RECORDS_COLLECTION).get());
  return snap.docs.map((d) => d.data() as MonthlyContributionRecord);
}

function summarise(records: MonthlyContributionRecord[], requiredAmount: number) {
  const cumulativeDeviation = records.reduce((sum, r) => sum + (r.deviation ?? 0), 0);
  const baselineFireYears = GOALS_CONFIG_2026_08_28.fire.yearsToRetirement;
  return {
    cumulativeDeviation,
    baselineFireYears,
    effectiveFireYears: computeEffectiveFireYears(baselineFireYears, cumulativeDeviation, requiredAmount),
    /** Unquantized drift, so the UI can show what's accumulating but not yet applied. */
    pendingShiftMonths: rawShiftMonths(cumulativeDeviation, requiredAmount),
    monthsRecorded: records.length,
  };
}

export async function GET(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  const year = Number(request.nextUrl.searchParams.get('year'));
  const month = Number(request.nextUrl.searchParams.get('month'));
  if (!Number.isFinite(year) || !Number.isFinite(month)) {
    return NextResponse.json({ error: 'year and month are required.' }, { status: 400 });
  }

  // 🔴 SAME INPUTS AS /api/investments/goals. Computed without the
  // already-accumulated balances, this endpoint returned ₹3,16,582 while the
  // goals endpoint returned ₹2,79,921 — and the Goals page renders BOTH as
  // "required per month". See accumulatedBalances.ts.
  const balances = await loadAccumulatedBalances();
  const requiredAmount = requiredMonthlyForExistingGoals(GOALS_CONFIG_2026_08_28, ASSUMED_RETURN_RATE, {
    marketPortfolioToday: balances.marketPortfolioToday,
    fixedIncomeToday: balances.fixedIncomeToday,
  });

  // Same resilience pattern as every other route in this feature: a transient
  // Firestore failure degrades to a plausible default rather than crashing to
  // an empty 500. See PROJECT_MEMORY §19-21, §24.
  let records: MonthlyContributionRecord[] = [];
  let recordsError: string | null = null;
  try {
    records = await loadAllRecords();
  } catch {
    recordsError = 'Could not load your recorded months right now.';
  }

  const existing = records.find((r) => r.year === year && r.month === month) ?? null;

  return NextResponse.json({
    record: existing,
    requiredAmount,
    shortfall: existing ? computeShortfall(requiredAmount, existing.actualAmount) : 0,
    ...summarise(records, requiredAmount),
    recordsError,
  });
}

export async function POST(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }
  const b = body as Record<string, unknown>;
  const year = Number(b.year);
  const month = Number(b.month);
  const actualAmount = Number(b.actualAmount);
  if (!Number.isFinite(year) || !Number.isFinite(month)) {
    return NextResponse.json({ error: 'year and month are required.' }, { status: 400 });
  }
  if (!Number.isFinite(actualAmount) || actualAmount < 0) {
    return NextResponse.json({ error: 'actualAmount must be a non-negative number.' }, { status: 400 });
  }

  try {
    // One writer for this record, shared with the contributions route so saving
    // a plan and recording the month cannot diverge (monthlyContributionStore).
    const record = await upsertMonthlyContribution({
      year,
      month,
      actualAmount,
      assumedReturnRate: ASSUMED_RETURN_RATE,
    });
    const requiredAmount = record.requiredAmount;

    const records = await loadAllRecords();

    return NextResponse.json({
      record,
      requiredAmount,
      shortfall: computeShortfall(requiredAmount, actualAmount),
      ...summarise(records, requiredAmount),
      recordsError: null,
    });
  } catch {
    return NextResponse.json({ error: 'Could not save this month — please try again.' }, { status: 502 });
  }
}
