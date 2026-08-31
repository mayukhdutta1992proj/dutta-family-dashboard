// src/app/api/investments/goals/route.ts
// GET    — the four official goals (with required monthly SIP each) + every
//          stored custom goal, evaluated against a monthly pool.
// POST   — add one custom goal (name, targetToday, horizonYears).
// DELETE — remove one custom goal by id.
//
// 🔒 Suggestion/record only, same as every other investments route — no
// transaction path. See CLAUDE.md rule 23.

import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { getAdminDb, withFirestoreRetry } from '@/lib/firebaseAdmin';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import {
  CustomGoal,
  GOALS_CONFIG_2026_08_28,
  calculateFireCorpus,
  foldedGoalWithdrawals,
  evaluateCustomGoals,
  futureValue,
  requiredMonthlyForExistingGoals,
  requiredMonthlySip,
} from '@/lib/investments/goals';
import { loadAccumulatedBalances } from '@/lib/investments/investmentStore';


const COLLECTION = 'investment_custom_goals';
const DEFAULT_MONTHLY_POOL = 70000; // mirrors the /investments page's own default

async function guard(request: NextRequest) {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }
  return null;
}

async function loadCustomGoals(): Promise<CustomGoal[]> {
  const db = getAdminDb();
  const snap = await withFirestoreRetry(() => db.collection(COLLECTION).orderBy('createdAt', 'asc').get());
  return snap.docs.map((d) => d.data() as CustomGoal);
}

/**
 * `fixedIncomeToday` comes from the fixed-income ledger when it has entries,
 * and falls back to the config figure when it is empty.
 *
 * One source of truth matters here: the sleeve nets directly off the FIRE
 * corpus, so a hardcoded ₹60L sitting beside a ledger the user actually
 * maintains would make the headline number quietly wrong the moment they
 * recorded a withdrawal.
 */
function officialGoalsSummary(
  rate: number,
  fixedIncomeToday: number | null,
  marketPortfolioToday: number | null,
) {
  const config = GOALS_CONFIG_2026_08_28;
  const fireInputs = {
    ...config.fire,
    // `?? 0` because the config no longer holds a stand-in figure. A null here
    // means the read failed, which `fixedIncomeIsLive: false` reports — the
    // number is not silently invented either way.
    existingFixedIncomeToday: fixedIncomeToday ?? 0,
    existingMarketPortfolioToday: marketPortfolioToday ?? 0,
    marketGrowthRate: rate,
    // House and marriage are now withdrawals INSIDE this corpus, each on its
    // own line but inside one total (user, 2026-08-31).
    additionalLumpWithdrawals: foldedGoalWithdrawals(config),
  };
  const fire = calculateFireCorpus(fireInputs);
  const fireMonthly = requiredMonthlySip(fire.netNewInvestingNeeded, config.fire.yearsToRetirement, rate);
  const fixedIncomeIsLive = fixedIncomeToday !== null;

  const houseNominal = futureValue({
    targetToday: config.house.targetToday,
    horizonYears: config.house.horizonYears,
    inflationRate: config.house.inflationRate,
  });
  // No separate monthly for house or marriage any more: both are funded from
  // the FIRE corpus, so their cost is already inside `fireMonthly`. Reporting a
  // second SIP beside it would charge for the same goal twice.

  const marriageMidpoint = (config.marriage.targetTodayLow + config.marriage.targetTodayHigh) / 2;
  const marriageNominal = futureValue({
    targetToday: marriageMidpoint,
    horizonYears: config.marriage.horizonYears,
    inflationRate: config.marriage.inflationRate,
  });


  return {
    fire: {
      targetNominal: fire.totalCapitalRequired,
      steadySpendCorpus: fire.corpusForSteadySpend,
      lumpWithdrawals: fire.lumpWithdrawals,
      fixedIncomeFutureValue: fire.fixedIncomeFutureValue,
      fixedIncomeToday: fireInputs.existingFixedIncomeToday,
      fixedIncomeIsLive,
      netNewInvestingNeeded: fire.netNewInvestingNeeded,
      yearsToTarget: config.fire.yearsToRetirement,
      requiredMonthly: fireMonthly,
      // "Total amounts accommodated so far" — one headline figure, with the two
      // legs beside it because they compound at different rates.
      accumulatedToday: fire.accumulatedToday,
      marketPortfolioFutureValue: fire.marketPortfolioFutureValue,
      marketPortfolioIsLive: marketPortfolioToday !== null,
    },
    house: {
      targetNominal: houseNominal,
      yearsToTarget: config.house.horizonYears,
      isSoftTarget: config.house.isSoftTarget,
      fundedFromFireCorpus: true,
    },
    marriage: {
      targetNominalLow: futureValue({ targetToday: config.marriage.targetTodayLow, horizonYears: config.marriage.horizonYears, inflationRate: config.marriage.inflationRate }),
      targetNominalHigh: futureValue({ targetToday: config.marriage.targetTodayHigh, horizonYears: config.marriage.horizonYears, inflationRate: config.marriage.inflationRate }),
      yearsToTarget: config.marriage.horizonYears,
      // 🔴 The amount ACTUALLY folded into the corpus is the midpoint. The page
      // was showing only the low–high range, so the one figure the FIRE target
      // is built from appeared nowhere — the reader could not reconcile the
      // range against the total.
      targetNominalFunded: futureValue({
        targetToday: marriageMidpoint,
        horizonYears: config.marriage.horizonYears,
        inflationRate: config.marriage.inflationRate,
      }),
      fundedFromFireCorpus: true,
    },
    // Same inputs as the FIRE row above, so the two figures agree. With house
    // and marriage folded in there is exactly ONE requirement, and this is it.
    totalRequiredMonthly: requiredMonthlyForExistingGoals(config, rate, {
      marketPortfolioToday: marketPortfolioToday ?? 0,
      fixedIncomeToday: fireInputs.existingFixedIncomeToday,
    }),
  };
}

export async function GET(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  const monthlyPool = Number(request.nextUrl.searchParams.get('monthlyPool') || DEFAULT_MONTHLY_POOL);
  if (!Number.isFinite(monthlyPool) || monthlyPool < 0) {
    return NextResponse.json({ error: 'Invalid monthlyPool.' }, { status: 400 });
  }

  // The FIRE horizon shown HERE is the baseline target — the effective,
  // performance-adjusted horizon lives on the monthly-tracking endpoint
  // (it depends on recorded contributions, which this route doesn't read).
  const config = GOALS_CONFIG_2026_08_28;

  // officialGoals is pure computation (no I/O) — it must always render even
  // if the custom-goals store is unavailable, rather than the whole route
  // failing over one Firestore hiccup.
  let customGoals: CustomGoal[] = [];
  let customGoalsError: string | null = null;
  try {
    customGoals = await loadCustomGoals();
  } catch {
    customGoalsError = 'Could not load your custom goals right now — the four life goals above are unaffected.';
  }

  const evaluations = customGoalsError
    ? []
    : evaluateCustomGoals({ goals: customGoals, monthlyPool, config });

  // The fixed-income sleeve, read live. A failure here falls back to the
  // config figure rather than taking the whole goals page down — the other
  // three goals do not depend on it at all.
  // One loader, shared with /api/investments/goals/monthly so the two can no
  // longer drift (accumulatedBalances.ts).
  const balances = await loadAccumulatedBalances();
  const fixedIncomeToday = balances.fixedIncomeIsLive ? balances.fixedIncomeToday : null;
  const marketPortfolioToday = balances.marketIsLive ? balances.marketPortfolioToday : null;

  return NextResponse.json({
    monthlyPool,
    officialGoals: officialGoalsSummary(0.11, fixedIncomeToday, marketPortfolioToday),
    customGoals: evaluations,
    customGoalsError,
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
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  const targetToday = Number(b.targetToday);
  const horizonYears = Number(b.horizonYears);

  if (!name || name.length > 80) {
    return NextResponse.json({ error: 'Name is required (max 80 chars).' }, { status: 400 });
  }
  if (!Number.isFinite(targetToday) || targetToday <= 0) {
    return NextResponse.json({ error: 'targetToday must be a positive number.' }, { status: 400 });
  }
  if (!Number.isFinite(horizonYears) || horizonYears <= 0 || horizonYears > 60) {
    return NextResponse.json({ error: 'horizonYears must be between 0 and 60.' }, { status: 400 });
  }

  const goal: CustomGoal = {
    id: randomUUID(),
    name,
    targetToday,
    horizonYears,
    createdAt: Date.now(),
  };

  try {
    const db = getAdminDb();
    await withFirestoreRetry(() => db.collection(COLLECTION).doc(goal.id).set(goal));
  } catch {
    return NextResponse.json({ error: 'Could not save the goal — please try again.' }, { status: 502 });
  }

  return NextResponse.json({ goal }, { status: 201 });
}

export async function DELETE(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  const id = request.nextUrl.searchParams.get('id');
  if (!id) {
    return NextResponse.json({ error: 'Missing id.' }, { status: 400 });
  }

  try {
    const db = getAdminDb();
    await withFirestoreRetry(() => db.collection(COLLECTION).doc(id).delete());
  } catch {
    return NextResponse.json({ error: 'Could not remove the goal — please try again.' }, { status: 502 });
  }

  return NextResponse.json({ deleted: id });
}
