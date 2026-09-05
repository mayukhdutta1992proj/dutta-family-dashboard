// src/lib/investments/goals.ts
// ─────────────────────────────────────────────────────────────────────────────
// FIRE + life-goal corpus calculations, and the liability-matched de-risking
// glide path that protects each goal's funds as its date approaches.
//
// PURE — no I/O, no Firestore, no fetch. Every input is passed in, so this is
// directly unit-testable, same discipline as usAllocation.ts and tiltEngine.
//
// DESIGN, decided with the user 2026-08-28:
//   - Four goals: FIRE/retirement, own house, marriage, and education (folded
//     INTO the FIRE corpus as a large scheduled withdrawal, not a separate
//     pre-retirement pot — the user's explicit choice).
//   - A fifth goal, a contingency fund (₹6-12L), was considered and then
//     REMOVED (2026-08-28, same day) — the user pointed out it's already
//     covered many times over by the ₹60L existing fixed income (FD/PPF/EPF/
//     gratuity), so carving out a SEPARATE monthly SIP for it would double-
//     count money that already exists. Not deleted silently — recorded here
//     and in PROJECT_MEMORY.md so a future change doesn't reintroduce it
//     without re-checking that assumption still holds (e.g. if the fixed
//     income figure is ever revised down near ₹6-12L, this needs revisiting).
//   - Each today's-₹ goal is inflated to a NOMINAL target at its own date,
//     using its OWN inflation rate — never one global rate. Education is the
//     exception: it was given directly as an already-inflated nominal figure
//     (₹2Cr by 2043 @10%/yr), so it must never be inflated a second time.
//   - Existing fixed income (₹60L: FD/PPF/EPF/gratuity) nets against the FIRE
//     corpus by projecting IT forward at its own rate (6.5%/yr) to the same
//     date, never by subtracting today's value from a future target — that
//     would understate what the fixed-income leg will actually be worth.
//
// 🔴 KNOWN SIMPLIFICATION, told to the user plainly and not hidden here:
//   routing the ₹2Cr education cost through the FIRE corpus as a lump
//   withdrawal 2 years into retirement (2043, vs a 2041 retirement date)
//   introduces sequence-of-returns risk that a flat "33× annual spend"
//   multiple does not model. This module does not simulate that — it treats
//   the lump withdrawal as an additive capital requirement. The liability-
//   matched glide path below is the user's requested mitigation for that
//   risk, not a full retirement-drawdown Monte Carlo.
// ─────────────────────────────────────────────────────────────────────────────

// ── Liability-matched glide path ───────────────────────────────────────────

import { FIXED_INCOME_GROWTH_RATE, yearsBetween } from './fixedIncome';
/**
 * [yearsToTarget, safeAssetFraction] breakpoints, furthest-out first.
 * More than the first breakpoint's year away → 0 (fully growth-oriented,
 * de-risking hasn't started). At or past the last breakpoint → that fraction.
 * Between breakpoints, linearly interpolated — a goal shouldn't jump 20
 * percentage points overnight on an exact anniversary.
 */
export type GlideBreakpoint = readonly [yearsToTarget: number, safeFraction: number];

export const DEFAULT_GLIDE_SCHEDULE: readonly GlideBreakpoint[] = [
  [5, 0.20],
  [4, 0.40],
  [3, 0.60],
  [2, 0.80],
  [1, 0.95],
  [0, 1.00],
];

export function safeAssetFraction(
  yearsToTarget: number,
  schedule: readonly GlideBreakpoint[] = DEFAULT_GLIDE_SCHEDULE,
): number {
  const first = schedule[0];
  const last = schedule[schedule.length - 1];
  // Strictly greater than the furthest breakpoint — AT that many years out
  // is the start of the glide (its scheduled fraction), not before it.
  if (yearsToTarget > first[0]) return 0;
  if (yearsToTarget <= last[0]) return last[1];

  for (let i = 0; i < schedule.length - 1; i++) {
    const [yHi, fHi] = schedule[i];
    const [yLo, fLo] = schedule[i + 1];
    if (yearsToTarget <= yHi && yearsToTarget >= yLo) {
      const t = (yHi - yearsToTarget) / (yHi - yLo);
      return fHi + t * (fLo - fHi);
    }
  }
  return 0;
}

export type RiskSignal = 'elevated' | 'normal';

/**
 * Asymmetric by design: an 'elevated' signal pulls the glide forward (as if
 * closer to the deadline), moving MORE money to safety, sooner. A 'normal'
 * signal changes nothing — it never relaxes safety to chase growth. This is
 * the direct encoding of "not interested to gain much or lose much": the
 * mechanism can only ratchet toward caution, never away from it.
 */
export function cautiousSafeAssetFraction(
  yearsToTarget: number,
  signal: RiskSignal,
  opts?: { schedule?: readonly GlideBreakpoint[]; accelerationYears?: number },
): number {
  const schedule = opts?.schedule ?? DEFAULT_GLIDE_SCHEDULE;
  const base = safeAssetFraction(yearsToTarget, schedule);
  if (signal !== 'elevated') return base;
  const accel = opts?.accelerationYears ?? 1;
  const accelerated = safeAssetFraction(yearsToTarget - accel, schedule);
  return Math.max(base, accelerated);
}

// ── Generic today's-₹ → nominal-at-date goal ───────────────────────────────

export interface SimpleGoalInputs {
  /** Value stated in today's rupees. */
  targetToday: number;
  horizonYears: number;
  /** This goal's OWN inflation rate — never a shared global constant. */
  inflationRate: number;
}

/** Projects a today's-₹ target to its nominal value at the target date. */
export function futureValue(inputs: SimpleGoalInputs): number {
  return inputs.targetToday * Math.pow(1 + inputs.inflationRate, inputs.horizonYears);
}

// ── FIRE corpus ─────────────────────────────────────────────────────────────

export interface LumpWithdrawal {
  label: string;
  /** Nominal ₹ at the date it's withdrawn — NOT today's ₹. Education was
   *  given this way already; do not run it through futureValue() again. */
  amountNominal: number;
  /** Years from now this withdrawal happens — may differ from yearsToRetirement. */
  yearFromNow: number;
}

export interface FireInputs {
  monthlySpendToday: number;
  /** e.g. 33 for a ~3.03% SWR. */
  multiplier: number;
  yearsToRetirement: number;
  spendInflationRate: number;
  existingFixedIncomeToday: number;
  fixedIncomeGrowthRate: number;
  additionalLumpWithdrawals?: LumpWithdrawal[];
  /** Mutual funds, equities, SGB and US stocks already held, at today's value. */
  existingMarketPortfolioToday?: number;
  /** Rate that portfolio is assumed to compound at — the equity assumption. */
  marketGrowthRate?: number;
  /**
   * Years already served since the plan was set. Defaults to 0.
   *
   * 🔴 THE CLOCK USED TO STAND STILL. `yearsToRetirement` was a hardcoded 15
   * that nothing decremented, so every recalculation assumed fifteen years
   * remained — while the target was re-inflated fifteen years from *today*. A
   * rolling window that never arrives.
   *
   * The visible symptom was that syncing money in made the requirement fall far
   * more than it should: a rupee already counted as a future SIP instalment was
   * re-counted as a lump with a fresh fifteen years to compound. Paying exactly
   * the required amount and syncing each month drove ₹2,48,590 down to
   * ₹2,13,733 within a year — a 14% fall with the finish line no closer.
   */
  elapsedYears?: number;
}

export interface FireResult {
  /**
   * What is already accumulated, TODAY, as one headline figure plus its legs.
   *
   * 🔴 Shown as a single total, but PROJECTED AS TWO LEGS. Fixed income
   * compounds at 6% and the market portfolio at the equity assumption; blending
   * them into one rate would misstate both (rule 35 — separate sleeves, separate
   * valuation). So the user sees one number and the arithmetic keeps them apart.
   */
  accumulatedToday: { market: number; fixedIncome: number; total: number };
  /** Market portfolio today, projected forward to the retirement date. */
  marketPortfolioFutureValue: number;
  /** Annual spend at retirement, inflated from today's monthly figure. */
  futureAnnualSpend: number;
  /** Corpus needed to fund steady spend alone (the classic 33× figure). */
  corpusForSteadySpend: number;
  lumpWithdrawals: LumpWithdrawal[];
  /**
   * Simple sum of corpusForSteadySpend + all lump withdrawals. This adds
   * nominal figures from DIFFERENT dates (e.g. 2041 retirement corpus +
   * 2043 education withdrawal) — a stated simplification, not a true
   * single point-in-time number. See the module-level comment.
   */
  totalCapitalRequired: number;
  /** Existing fixed income, projected forward to the retirement date. */
  fixedIncomeFutureValue: number;
  /** What must come from new investing, after netting fixed income. */
  netNewInvestingNeeded: number;
  /** Years left to the retirement date: `yearsToRetirement − elapsedYears`. */
  remainingYears: number;
}

export function calculateFireCorpus(inputs: FireInputs): FireResult {
  // 🔴 TWO DIFFERENT HORIZONS, AND SWAPPING THEM IS THE BUG THIS FIXES.
  //
  // The TARGET is a fixed nominal sum at a fixed date — ₹14.39Cr in 2041 — so
  // it is inflated over the FULL `yearsToRetirement` from the plan's start and
  // must not shrink as time passes. Using the remaining horizon here would
  // quietly lower the goal every month.
  //
  // The PROJECTIONS are the opposite: money held today has only the REMAINING
  // runway to compound, and the SIP has only the remaining months to run.
  const remainingYears = Math.max(0, inputs.yearsToRetirement - Math.max(0, inputs.elapsedYears ?? 0));

  const futureAnnualSpend =
    inputs.monthlySpendToday * 12 * Math.pow(1 + inputs.spendInflationRate, inputs.yearsToRetirement);
  const corpusForSteadySpend = futureAnnualSpend * inputs.multiplier;

  const lumpWithdrawals = inputs.additionalLumpWithdrawals ?? [];
  const lumpSum = lumpWithdrawals.reduce((sum, w) => sum + w.amountNominal, 0);

  const totalCapitalRequired = corpusForSteadySpend + lumpSum;

  const fixedIncomeFutureValue =
    inputs.existingFixedIncomeToday * Math.pow(1 + inputs.fixedIncomeGrowthRate, remainingYears);

  // 🔴 WHAT IS ALREADY INVESTED MUST BE NETTED OFF TOO.
  //
  // Fixed income was projected forward and subtracted from day one, but the
  // MARKET portfolio never was — so the app asked for a monthly SIP as though
  // the user held nothing in mutual funds, equities, the SGB or US stocks. On
  // this portfolio that is ₹34.8L compounding for fifteen years, which is not a
  // rounding error. Projected at the same rate new investing is assumed to earn,
  // because it is the same kind of money in the same kind of assets.
  const marketPortfolioFutureValue =
    (inputs.existingMarketPortfolioToday ?? 0) *
    Math.pow(1 + (inputs.marketGrowthRate ?? 0), remainingYears);

  const netNewInvestingNeeded = Math.max(
    0,
    totalCapitalRequired - fixedIncomeFutureValue - marketPortfolioFutureValue,
  );

  const market = inputs.existingMarketPortfolioToday ?? 0;

  return {
    accumulatedToday: {
      market,
      fixedIncome: inputs.existingFixedIncomeToday,
      total: market + inputs.existingFixedIncomeToday,
    },
    futureAnnualSpend,
    corpusForSteadySpend,
    lumpWithdrawals,
    totalCapitalRequired,
    fixedIncomeFutureValue,
    marketPortfolioFutureValue,
    netNewInvestingNeeded,
    remainingYears,
  };
}

// ── The four goals, as agreed with the user on 2026-08-28 ─────────────────
// Every number here is a recorded USER INPUT or an explicit assumption
// flagged in conversation — nothing invented silently. Treat this as the
// starting configuration, editable once a real goals UI exists.

/**
 * Widened, mutable-shaped config type — deliberately NOT `typeof
 * GOALS_CONFIG_2026_08_28` with `as const`. Functions that build a modified
 * copy (estimateFireDelayYears's internal spread,
 * etc.) need `yearsToRetirement` typed as `number`, not the literal `15` —
 * `as const` narrowing broke exactly that the first time this was tried.
 */
export interface GoalsConfig {
  fire: {
    monthlySpendToday: number;
    multiplier: number;
    yearsToRetirement: number;
    /** ISO date the 15-year clock started. The retirement date is
     *  `startedOn + yearsToRetirement`, and it does not move. */
    startedOn: string;
    spendInflationRate: number;
    existingFixedIncomeToday: number;
    fixedIncomeGrowthRate: number;
    additionalLumpWithdrawals: LumpWithdrawal[];
  };
  house: {
    targetToday: number;
    horizonYears: number;
    inflationRate: number;
    isSoftTarget: boolean;
  };
  marriage: {
    targetTodayLow: number;
    targetTodayHigh: number;
    horizonYears: number;
    inflationRate: number;
  };
}

export const GOALS_CONFIG_2026_08_28: GoalsConfig = {
  fire: {
    monthlySpendToday: 100_000,
    multiplier: 33,
    yearsToRetirement: 15,
    // 🔴 THE PLAN IS ANCHORED TO A DATE, so the horizon can be DERIVED rather
    // than assumed. Retirement is 2041-08-28 and stays there; what shrinks is
    // the runway. Before this, every recalculation assumed a fresh 15 years.
    startedOn: '2026-08-28',
    spendInflationRate: 0.06,
    // 🔴 ZERO, DELIBERATELY. This was ₹60L as a "fallback while the ledger is
    // empty" — but the ledger being empty means the user has recorded no fixed
    // income, and standing in an illustrative ₹60L then INFLATED what they had
    // accumulated and REDUCED the SIP the app asked for. An error in the
    // user's favour is the worst kind here: it under-saves silently.
    //
    // The fixed-income ledger (`fixed_income_entries`, entered on the Holdings
    // page) is the only source. Empty means zero, not "assume something".
    existingFixedIncomeToday: 0,
    // 6%, per the user's instruction when the sleeve was made enterable
    // (2026-08-29). Was 0.065. Kept in sync via FIXED_INCOME_GROWTH_RATE.
    fixedIncomeGrowthRate: FIXED_INCOME_GROWTH_RATE,
    additionalLumpWithdrawals: [
      {
        label: 'Education (folded into FIRE corpus per user decision)',
        amountNominal: 20_000_000, // ₹2Cr, given directly as nominal 2043 figure
        yearFromNow: 17,
      },
    ],
  },
  house: {
    targetToday: 10_000_000, // ~₹1Cr
    horizonYears: 10, // soft target — assumption, flagged to user, adjustable
    inflationRate: 0.06,
    /** Soft target: gets a dedicated monthly slice, but the horizon itself
     *  may compress or stretch — not a hard deadline like the others. */
    isSoftTarget: true,
  },
  marriage: {
    targetTodayLow: 2_500_000,
    targetTodayHigh: 3_000_000,
    horizonYears: 24, // midpoint of the ~23-25yr daughter-linked estimate
    inflationRate: 0.06,
  },
};

/**
 * House and marriage as NOMINAL lump withdrawals inside the FIRE corpus.
 *
 * Decided with the user 2026-08-31: they are goals to be met FROM the
 * retirement corpus, not separate pots beside it — "separate line, but the
 * total should be the FIRE allocation". Education was already handled this way
 * since 2026-08-28, so all three now sit on the same footing.
 *
 * 🔴 This RAISES the FIRE corpus target rather than hiding the goals inside the
 * old one. Money withdrawn for a house at year 10 cannot also fund 33× annual
 * spend, so the capital requirement genuinely grows — presenting the goals as
 * "already covered" by an unchanged number would be arithmetic that does not
 * hold. What DOES fall away is their separate monthly SIPs: one requirement,
 * one contribution.
 *
 * Each is inflated at its OWN rate over its OWN horizon, never a global one.
 */
export function foldedGoalWithdrawals(config: GoalsConfig): LumpWithdrawal[] {
  const marriageMidpoint = (config.marriage.targetTodayLow + config.marriage.targetTodayHigh) / 2;
  return [
    ...config.fire.additionalLumpWithdrawals,
    {
      label: 'Own house',
      amountNominal: futureValue({
        targetToday: config.house.targetToday,
        horizonYears: config.house.horizonYears,
        inflationRate: config.house.inflationRate,
      }),
      yearFromNow: config.house.horizonYears,
    },
    {
      label: "Daughter's marriage",
      amountNominal: futureValue({
        targetToday: marriageMidpoint,
        horizonYears: config.marriage.horizonYears,
        inflationRate: config.marriage.inflationRate,
      }),
      yearFromNow: config.marriage.horizonYears,
    },
  ];
}

// ── Custom, user-added small goals (car, bike, etc.) ───────────────────────
// Added 2026-08-28 at the user's request: a dynamic block where they can add
// an arbitrary small goal with a name and a timeline, and get told plainly
// whether it fits WITHOUT touching the FIRE date/number, or whether funding
// it would require delaying retirement — never a vague "maybe".

/**
 * Not derived from the goal's actual asset mix or glide path — a documented,
 * single flat assumption for "what could this money reasonably earn if
 * invested toward this goal." Deliberately conservative-ish (below the
 * 11-14% India range discussed elsewhere) since small goals often skew
 * toward safer assets sooner. Callers may override per evaluation.
 */
export const DEFAULT_ASSUMED_RETURN_RATE = 0.11;

/** Used only when a goal has no stated inflation rate — car/bike-type goals
 *  weren't discussed with a rate, so this borrows the general 6%/yr already
 *  used for house/marriage rather than inventing something goal-specific. */
export const DEFAULT_CUSTOM_GOAL_INFLATION = 0.06;

/**
 * Years served since the plan started, by calendar anniversary — never
 * negative, and never past the plan's own length.
 *
 * Reuses `yearsBetween` from the fixed-income sleeve rather than a second
 * date routine: two implementations of one calendar calculation diverge
 * eventually, and that module already documents why `days / 365.2425` is wrong.
 */
export function elapsedPlanYears(
  config: GoalsConfig,
  todayIso: string = new Date().toISOString().slice(0, 10),
): number {
  return Math.min(config.fire.yearsToRetirement, yearsBetween(config.fire.startedOn, todayIso));
}

/** The retirement date itself: `startedOn` + the plan's length. Fixed. */
export function retirementDateIso(config: GoalsConfig): string {
  const start = new Date(`${config.fire.startedOn}T00:00:00Z`);
  const d = new Date(
    Date.UTC(start.getUTCFullYear() + config.fire.yearsToRetirement, start.getUTCMonth(), start.getUTCDate()),
  );
  return d.toISOString().slice(0, 10);
}

/**
 * Standard ordinary-annuity SIP formula, solved for the monthly payment:
 *   FV = PMT × [((1+r)^n - 1) / r]   =>   PMT = FV × r / ((1+r)^n - 1)
 * A non-positive horizon means the money is needed now — there's no time to
 * grow it, so the "required monthly" degenerates to the lump sum itself.
 */
export function requiredMonthlySip(futureValueTarget: number, years: number, annualReturnRate: number): number {
  if (years <= 0) return futureValueTarget;
  const n = years * 12;
  const r = annualReturnRate / 12;
  if (r === 0) return futureValueTarget / n;
  return (futureValueTarget * r) / (Math.pow(1 + r, n) - 1);
}

/**
 * The combined monthly SIP the four already-agreed goals need, at the given
 * assumed return rate. This is the baseline a new custom goal's headroom is
 * measured against — "achievable" means fitting on TOP of this, not instead
 * of it.
 */
export function requiredMonthlyForExistingGoals(
  config: GoalsConfig,
  assumedReturnRate: number = DEFAULT_ASSUMED_RETURN_RATE,
  /**
   * Already-accumulated balances. Optional, but when the caller has them they
   * MUST be passed: without them this returns a different figure from the FIRE
   * row on the same page, and two numbers that should be identical disagreeing
   * reads as a bug in whichever one the user trusts less.
   */
  existing?: { marketPortfolioToday?: number; fixedIncomeToday?: number },
  /** Defaults to the real elapsed time since `config.fire.startedOn`. */
  elapsedYears?: number,
): number {
  // 🔴 ONE requirement, ONE contribution. House and marriage are now lump
  // withdrawals INSIDE the FIRE corpus (`foldedGoalWithdrawals`), so their cost
  // is already inside `netNewInvestingNeeded`. Adding separate SIPs for them
  // here as well would charge the user twice for the same two goals.
  const fire = calculateFireCorpus({
    ...config.fire,
    existingFixedIncomeToday: existing?.fixedIncomeToday ?? config.fire.existingFixedIncomeToday,
    existingMarketPortfolioToday: existing?.marketPortfolioToday ?? 0,
    marketGrowthRate: assumedReturnRate,
    additionalLumpWithdrawals: foldedGoalWithdrawals(config),
    elapsedYears: elapsedYears ?? elapsedPlanYears(config),
  });
  // 🔴 SOLVED OVER WHAT REMAINS, not the plan's full length. Using the full 15
  // years here would spread the shortfall over months that have already passed
  // — the annuity equivalent of the standing clock.
  return requiredMonthlySip(fire.netNewInvestingNeeded, fire.remainingYears, assumedReturnRate);
}

export interface CustomGoal {
  id: string;
  name: string;
  /** Today's ₹. */
  targetToday: number;
  horizonYears: number;
  inflationRate?: number;
  createdAt?: number;
}

/**
 * Searches forward year-by-year for the soonest retirement delay that makes
 * the (now-reduced) FIRE contribution sufficient. Deterministic and bounded
 * — returns null rather than an ever-larger guess if it can't resolve within
 * maxExtraYears, which is itself a signal worth surfacing ("this isn't a
 * small delay, it's a different plan").
 *
 * Note: `additionalLumpWithdrawals[].yearFromNow` (e.g. education, fixed to
 * 2043) does NOT shift when retirement delays — that date is tied to the
 * child's timeline, not the parent's retirement age. Pushing retirement out
 * can therefore move a withdrawal from "after" to "before" the new
 * retirement date; the additive total still sums correctly, but the
 * sequence-of-returns caveat already recorded for this module applies with
 * even more force in that case.
 */
export function estimateFireDelayYears(params: {
  fire: FireInputs;
  monthlyAvailableForFire: number;
  assumedReturnRate?: number;
  maxExtraYears?: number;
}): { extraYearsNeeded: number | null; newYearsToRetirement: number | null } {
  const rate = params.assumedReturnRate ?? DEFAULT_ASSUMED_RETURN_RATE;
  const maxExtra = params.maxExtraYears ?? 20;

  for (let extra = 0; extra <= maxExtra; extra++) {
    const years = params.fire.yearsToRetirement + extra;
    const result = calculateFireCorpus({ ...params.fire, yearsToRetirement: years });
    const required = requiredMonthlySip(result.netNewInvestingNeeded, years, rate);
    if (required <= params.monthlyAvailableForFire) {
      return { extraYearsNeeded: extra, newYearsToRetirement: years };
    }
  }
  return { extraYearsNeeded: null, newYearsToRetirement: null };
}

export interface CustomGoalEvaluation {
  goal: CustomGoal;
  targetNominal: number;
  requiredMonthlyContribution: number;
  headroomAvailable: number;
  achievable: boolean;
  /** 0 when achievable. */
  shortfallPerMonth: number;
  /** null when achievable, or when no FIRE context was supplied. */
  fireImpact: { extraYearsNeeded: number | null; newYearsToRetirement: number | null } | null;
}

/**
 * The core "is this achievable" check the user asked for: does the new
 * goal's required monthly SIP fit inside the headroom left over after the
 * four existing goals? If not, computes what delaying FIRE would take to
 * absorb the shortfall — an honest number, not a vague warning.
 */
export function evaluateCustomGoal(params: {
  goal: CustomGoal;
  monthlyHeadroom: number;
  assumedReturnRate?: number;
  fireContext?: { fire: FireInputs; monthlyAvailableForFire: number };
}): CustomGoalEvaluation {
  const rate = params.assumedReturnRate ?? DEFAULT_ASSUMED_RETURN_RATE;
  const inflationRate = params.goal.inflationRate ?? DEFAULT_CUSTOM_GOAL_INFLATION;

  const targetNominal = futureValue({
    targetToday: params.goal.targetToday,
    horizonYears: params.goal.horizonYears,
    inflationRate,
  });
  const requiredMonthlyContribution = requiredMonthlySip(targetNominal, params.goal.horizonYears, rate);
  const achievable = requiredMonthlyContribution <= params.monthlyHeadroom;
  const shortfallPerMonth = achievable ? 0 : requiredMonthlyContribution - params.monthlyHeadroom;

  let fireImpact: CustomGoalEvaluation['fireImpact'] = null;
  if (!achievable && params.fireContext) {
    const reducedFireMonthly = Math.max(0, params.fireContext.monthlyAvailableForFire - shortfallPerMonth);
    fireImpact = estimateFireDelayYears({
      fire: params.fireContext.fire,
      monthlyAvailableForFire: reducedFireMonthly,
      assumedReturnRate: rate,
    });
  }

  return {
    goal: params.goal,
    targetNominal,
    requiredMonthlyContribution,
    headroomAvailable: params.monthlyHeadroom,
    achievable,
    shortfallPerMonth,
    fireImpact,
  };
}

/**
 * Evaluates a LIST of custom goals against one shared monthly pool, funding
 * them in the given order (oldest-added first, by convention) — a waterfall,
 * not independent checks. Each goal's headroom is what's left after the four
 * official goals AND every custom goal ahead of it in the queue.
 *
 * Once one goal in the queue can't be funded, nothing is assumed left over
 * for goals after it (their headroom becomes 0) — simpler and more honest
 * than guessing a partial allocation.
 */
export function evaluateCustomGoals(params: {
  goals: CustomGoal[];
  monthlyPool: number;
  config: GoalsConfig;
  assumedReturnRate?: number;
}): CustomGoalEvaluation[] {
  const rate = params.assumedReturnRate ?? DEFAULT_ASSUMED_RETURN_RATE;
  const elapsed = elapsedPlanYears(params.config);
  const officialRequired = requiredMonthlyForExistingGoals(params.config, rate, undefined, elapsed);
  const fireOnly = calculateFireCorpus({ ...params.config.fire, elapsedYears: elapsed });
  const fireRequired = requiredMonthlySip(fireOnly.netNewInvestingNeeded, fireOnly.remainingYears, rate);

  let committed = officialRequired;
  const results: CustomGoalEvaluation[] = [];

  for (const goal of params.goals) {
    const headroom = params.monthlyPool - committed;
    const monthlyAvailableForFire = params.monthlyPool - (committed - fireRequired);
    const evalResult = evaluateCustomGoal({
      goal,
      monthlyHeadroom: headroom,
      assumedReturnRate: rate,
      fireContext: { fire: params.config.fire, monthlyAvailableForFire },
    });
    results.push(evalResult);
    committed = evalResult.achievable ? committed + evalResult.requiredMonthlyContribution : params.monthlyPool;
  }

  return results;
}

// ── Monthly actual-vs-required tracking — automatic time-shift model ──────
// Redesigned 2026-08-28: the first version offered a manual, discrete choice
// ("roll forward" vs "extend years") every time there was a shortfall. The
// user corrected this to a continuous, AUTOMATIC model instead:
//
//   - The required ₹/month is an ANCHOR — computed once from the baseline
//     goal config and held CONSTANT. It never grows because of a shortfall
//     (that was the old "roll forward" behaviour, and is gone).
//   - Every month's deviation (actual − required) accumulates into a running
//     total. A net shortfall pushes the FIRE horizon OUT; a net surplus
//     pulls it back IN — symmetric, so an exact offsetting overpayment
//     returns the horizon to precisely its baseline. Worked example from the
//     user: required 100/mo, target reached in 10yr. Invest 60 one month
//     (shortfall 40) → horizon extends by 40/100 = 0.4 months. Invest 140 the
//     next month (surplus 40) → horizon returns to exactly 10yr. Invest 60
//     again instead → the shortfall compounds and the horizon extends further.
//   - THRESHOLD (the user's caveat, corrected 2026-08-28): "don't change the
//     time if the amount difference is not substantial enough to increase
//     over a month." The horizon therefore moves in WHOLE MONTHS only —
//     sub-month drift accumulates internally but is never applied, so a
//     small gap doesn't jitter the retirement date. An earlier reading of
//     this caveat as "wait until the calendar month closes" was WRONG and
//     has been removed; the guard is about MAGNITUDE, not age.
//
// Only extends/contracts FIRE's horizon — house and marriage stay fixed.
// FIRE is the dominant driver of the combined monthly figure (~71% of it,
// per the Aug 2026 numbers), so this is the highest-leverage single lever,
// not a claim every goal should move together. Same documented scope as the
// original estimateFireDelayYears (still used elsewhere, for custom goals).

export function computeShortfall(requiredAmount: number, actualAmount: number): number {
  return Math.max(0, requiredAmount - actualAmount);
}

/** Signed ₹ deviation for one month: positive = surplus, negative = shortfall. */
export function monthlyDeviation(requiredAmount: number, actualAmount: number): number {
  return actualAmount - requiredAmount;
}

/**
 * Converts a cumulative ₹ deviation into a TIME shift, in years, using a
 * fixed monthly rate as the conversion factor. A net shortfall (negative
 * cumulativeDeviation) yields a POSITIVE time shift (horizon extends); a net
 * surplus (positive cumulativeDeviation) yields a NEGATIVE time shift.
 *
 * This function stays SYMMETRIC — it is the raw conversion, and the pending
 * drift readout needs the signed figure. The asymmetry the user asked for
 * (2026-09-03) is applied one level up, in `applyDeviation()`: a surplus is
 * not allowed to pull the retirement date in. Do not floor it here, or the
 * drift readout loses the ability to say "you are ahead".
 */
export function deviationToTimeShiftYears(cumulativeDeviation: number, requiredMonthly: number): number {
  if (requiredMonthly <= 0) return 0;
  return -cumulativeDeviation / (requiredMonthly * 12);
}

/** The FIRE horizon actually being tracked toward, given real performance. */
/**
 * The raw, unquantized shift in MONTHS. Kept separate from the applied
 * figure so the UI can show pending drift ("0.8 of a month accumulated —
 * nothing applied yet") rather than looking inert while a gap builds.
 */
export function rawShiftMonths(cumulativeDeviation: number, requiredMonthly: number): number {
  return deviationToTimeShiftYears(cumulativeDeviation, requiredMonthly) * 12;
}

/**
 * Truncates a shift to whole months, TOWARD ZERO — so 0.9 months of delay
 * applies as 0, and 0.9 months of gain applies as 0 too. Symmetric, and
 * never overstates a change in either direction.
 */
export function quantizeShiftToWholeMonths(shiftYears: number): number {
  return Math.trunc(shiftYears * 12) / 12;
}

/**
 * Present value of a monthly SIP at its end date — the exact inverse of
 * `requiredMonthlySip`, so `requiredMonthlySip(futureValueOfSip(m, y, r), y, r)`
 * returns `m`. Needed to convert a required-₹/month back into the capital it
 * is buying, which is the only way to net a surplus against it.
 */
export function futureValueOfSip(monthlyAmount: number, years: number, annualReturnRate: number): number {
  if (years <= 0) return monthlyAmount;
  const n = years * 12;
  const r = annualReturnRate / 12;
  if (r === 0) return monthlyAmount * n;
  return (monthlyAmount * (Math.pow(1 + r, n) - 1)) / r;
}

export interface DeviationEffect {
  /** Signed, unquantized drift in MONTHS. Negative = ahead of plan. */
  rawShiftMonths: number;
  /** Whole-month shift actually applied, in years. NEVER negative. */
  appliedShiftYears: number;
  /** baselineYears + appliedShiftYears. Never earlier than baseline. */
  effectiveFireYears: number;
  /** Of that horizon, how much is still to be served (total − elapsed). */
  remainingYears: number;
  /** Net ₹ invested above plan across every recorded month. 0 when behind. */
  cumulativeSurplus: number;
  /** The required ₹/month once the surplus is credited. ≤ requiredMonthly. */
  adjustedRequiredMonthly: number;
  /** requiredMonthly − adjustedRequiredMonthly. 0 when there is no surplus. */
  requiredMonthlyReduction: number;
}

/**
 * How a cumulative over/under-investment feeds back into the plan.
 *
 * 🔴 DELIBERATELY ASYMMETRIC (user instruction, 2026-09-03). The two directions
 * do NOT mirror each other, and that is the whole point of this function:
 *
 *   - **Behind plan** — the horizon moves OUT, in whole months, exactly as
 *     before. The required ₹/month is untouched.
 *   - **Ahead of plan** — the horizon does NOT move in. It is floored at the
 *     baseline. The benefit is taken as a REDUCED required ₹/month instead.
 *
 * The reasoning the user gave: retiring earlier than planned is not the reward
 * they want from investing extra — a lighter monthly commitment is. Pulling the
 * date in would also silently re-anchor every downstream figure to a target
 * date they never chose.
 *
 * The reduction is real arithmetic, not a gesture: the surplus is compounded
 * forward to the (unchanged) retirement date, subtracted from the capital the
 * current SIP is buying, and the SIP re-solved for what is left.
 *
 * ⚠️ OVERLAP, stated rather than hidden. `requiredMonthly` is itself computed
 * net of the live ledger balances, so once a surplus contribution is imported
 * into `investment_holdings` it lowers `requiredMonthly` on its own — and this
 * function then credits it a second time. The same overlap already exists in
 * the shortfall direction (less money in the ledger both raises the requirement
 * AND extends the horizon), and the user has accepted that behaviour. Recorded
 * here so a future reader knows it is a known simplification of the overlay
 * model, not an oversight. Closing it properly means reconciling recorded
 * contributions against ledger movements — which is what the reconcile flow
 * does, and is the right place to fix it if it ever matters.
 */
export function applyDeviation(params: {
  baselineYears: number;
  cumulativeDeviation: number;
  requiredMonthly: number;
  annualReturnRate?: number;
  /**
   * The surplus to actually CREDIT, when it differs from the raw net position.
   *
   * 🔴 Defaults to `max(0, cumulativeDeviation)`, but callers should override
   * it to exclude months already RECONCILED — money confirmed to have landed is
   * inside `investment_holdings`, which already lowered `requiredMonthly` via
   * the accumulated balances. Crediting it here as well would count the same
   * rupees twice and shrink the requirement roughly twice as fast as reality.
   */
  cumulativeSurplus?: number;
  /**
   * Months of the plan already served (one per recorded month).
   *
   * 🔴 THE REDUCTION IS SOLVED OVER THE MONTHS THAT REMAIN, NOT THE WHOLE
   * HORIZON. The user's own worked example is the specification: ₹1,000 needed
   * in 10 months is ₹100/month; pay ₹500 in month one and the rest is ₹500 over
   * NINE months — ₹55.6, not ₹600 over ten. Dividing by the full horizon
   * understates the drop, because a month has been used up. The total number of
   * months does not change; only how many are left.
   */
  elapsedMonths?: number;
}): DeviationEffect {
  const rate = params.annualReturnRate ?? DEFAULT_ASSUMED_RETURN_RATE;
  const raw = deviationToTimeShiftYears(params.cumulativeDeviation, params.requiredMonthly);

  // Floored at zero: a surplus produces a negative raw shift, and that shift is
  // discarded rather than applied. A shortfall passes through unchanged.
  const appliedShiftYears = Math.max(0, quantizeShiftToWholeMonths(raw));
  const effectiveFireYears = params.baselineYears + appliedShiftYears;

  const cumulativeSurplus = Math.max(0, params.cumulativeSurplus ?? params.cumulativeDeviation);

  // What is LEFT of the plan. The horizon itself is unchanged (that is the
  // whole point) — this is only how much of it has yet to be served.
  const remainingYears = Math.max(0, effectiveFireYears - Math.max(0, params.elapsedMonths ?? 0) / 12);

  let adjustedRequiredMonthly = params.requiredMonthly;
  if (cumulativeSurplus > 0 && params.requiredMonthly > 0 && remainingYears > 0) {
    // Paying exactly the requirement every month leaves this unchanged — an
    // annuity's payment does not move as its term is served. Only money ABOVE
    // the plan moves it, which is why a shortfall cannot reach this branch.
    const capitalStillToRaise = futureValueOfSip(params.requiredMonthly, remainingYears, rate);
    const surplusAtRetirement = cumulativeSurplus * Math.pow(1 + rate, remainingYears);
    const stillNeeded = Math.max(0, capitalStillToRaise - surplusAtRetirement);
    adjustedRequiredMonthly = requiredMonthlySip(stillNeeded, remainingYears, rate);
  }

  return {
    rawShiftMonths: raw * 12,
    appliedShiftYears,
    effectiveFireYears,
    remainingYears,
    cumulativeSurplus,
    adjustedRequiredMonthly,
    requiredMonthlyReduction: params.requiredMonthly - adjustedRequiredMonthly,
  };
}

/**
 * The FIRE horizon actually being tracked toward. Thin wrapper over
 * `applyDeviation` so there is ONE owner of the asymmetry (rule 58) — callers
 * that need only the date keep a simple signature, and cannot accidentally
 * reimplement the floor.
 */
export function computeEffectiveFireYears(
  baselineYears: number,
  cumulativeDeviation: number,
  requiredMonthly: number,
): number {
  return applyDeviation({ baselineYears, cumulativeDeviation, requiredMonthly }).effectiveFireYears;
}

export interface MonthlyContributionRecord {
  id: string;
  year: number;
  /** 0-indexed, matching the rest of the app's month convention. */
  month: number;
  actualAmount: number;
  /** The ANCHOR rate at the time this was recorded — constant, never
   *  inflated by a shortfall. Snapshotted so history stays honest even if
   *  the underlying goal config changes later. */
  requiredAmount: number;
  /** actualAmount - requiredAmount. Positive = surplus, negative = shortfall. */
  deviation: number;
  createdAt: number;
}
