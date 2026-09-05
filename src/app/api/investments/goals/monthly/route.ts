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
import type { RequiredMonthly } from '@/lib/investments/investmentStore';
import { loadRequiredMonthly, upsertMonthlyContribution } from '@/lib/investments/investmentStore';
import {
  DEFAULT_ASSUMED_RETURN_RATE,
  MonthlyContributionRecord,
  computeShortfall,
} from '@/lib/investments/goals';

const RECORDS_COLLECTION = 'investment_monthly_contributions';
// One owner for the rate (rule 58) — a local 0.11 here and a different default
// in goals.ts is exactly how two "required per month" figures diverged before.
const ASSUMED_RETURN_RATE = DEFAULT_ASSUMED_RETURN_RATE;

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
 * Shapes one `RequiredMonthly` into this endpoint's response fields.
 *
 * 🔴 THE COMPUTATION LIVES IN `loadRequiredMonthly()`, NOT HERE (rule 58). This
 * route, `/api/investments/goals` and `upsertMonthlyContribution()` all read
 * the same figure from that one owner — three copies under the same label is
 * how two different "required per month" values once shared a screen (§66).
 */
function summarise(required: RequiredMonthly) {
  return {
    cumulativeDeviation: required.cumulativeDeviationInr,
    baselineFireYears: required.baselineFireYears,
    effectiveFireYears: required.effectiveFireYears,
    /** Unquantized drift, so the UI can show what's accumulating but not yet applied. */
    pendingShiftMonths: required.rawShiftMonths,
    /**
     * `requiredAmount` in the response IS `adjustedInr` — the surplus-reduced
     * figure, displayed everywhere and stamped onto every record. `baseline`
     * ships alongside only so the page can caption what it was reduced FROM;
     * it is never rendered as a rival "required per month".
     */
    cumulativeSurplus: required.cumulativeSurplusInr,
    baselineRequiredAmount: required.baselineInr,
    requiredReduction: required.reductionInr,
    monthsRecorded: required.monthsRecorded,
    /** The clock: how much of the plan is served, what is left, and the fixed
     *  date it ends. Without these the page cannot show that time is passing. */
    elapsedYears: required.elapsedYears,
    remainingYears: required.remainingYears,
    retirementDate: required.retirementDate,
    /** False when the portfolio/fixed-income read failed. The requirement is
     *  then OVERSTATED (it nets nothing off), and the page must say so rather
     *  than presenting a plausible wrong number as fact — rule 36. */
    balancesAreLive: required.balancesAreLive,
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

  const required = await loadRequiredMonthly({ assumedReturnRate: ASSUMED_RETURN_RATE });
  const requiredAmount = required.adjustedInr;

  // The month's own record still needs a direct read; the summary above already
  // reflects every record via the shared loader.
  let existing: MonthlyContributionRecord | null = null;
  try {
    const db = getAdminDb();
    const snap = await withFirestoreRetry(() => db.collection(RECORDS_COLLECTION).doc(recordId(year, month)).get());
    existing = snap.exists ? (snap.data() as MonthlyContributionRecord) : null;
  } catch {
    // Falls through to the shared loader's own error, reported below.
  }

  return NextResponse.json({
    record: existing,
    requiredAmount,
    shortfall: existing ? computeShortfall(requiredAmount, existing.actualAmount) : 0,
    ...summarise(required),
    recordsError: required.recordsError,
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
    const required = await loadRequiredMonthly({ assumedReturnRate: ASSUMED_RETURN_RATE });

    return NextResponse.json({
      record,
      requiredAmount,
      shortfall: computeShortfall(requiredAmount, actualAmount),
      ...summarise(required),
      recordsError: required.recordsError,
    });
  } catch {
    return NextResponse.json({ error: 'Could not save this month — please try again.' }, { status: 502 });
  }
}
