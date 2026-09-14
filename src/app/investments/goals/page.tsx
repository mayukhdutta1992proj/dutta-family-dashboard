'use client';
// src/app/investments/goals/page.tsx
// Life goals + FIRE — a sub-page of /investments, reached the same way
// /investments is reached from Finance: one button, no separate nav entry.
//
// GUARDRAIL: suggests and records only, same as every /investments page.
// See CLAUDE.md rule 23. Gating is identical to /investments — proxy.ts
// matches by startsWith('/investments'), which already covers this path.
//
// Shares the dark institutional visual language established on /investments
// (see that file's header comment) — this sub-page must stay visually
// consistent with its parent, not with the rest of the app.

import { useCallback, useEffect, useState } from 'react';
import { HideAmountsToggle, MASK, formatInr, useHideAmounts } from '@/components/investments/AmountPrivacy';
import { useRouter } from 'next/navigation';
import AppShell from '@/components/layout/AppShell';
import { useAuth, hasInvestmentsAccess } from '@/contexts/AuthContext';
import { offlineSafeNavigate } from '@/lib/offlineSafeNavigate';
import { applyDeviation } from '@/lib/investments/goals';
import toast from 'react-hot-toast';

const TRAIL = [
  { label: 'Home', path: '/controller' },
  { label: 'Finance', path: '/finance' },
  { label: 'Investment Horizon', path: '/investments' },
] as const;

const INITIAL_POOL = 70000;

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;


/** Average month length — 365.25/12, so leap years don't skew a long horizon. */
const DAYS_PER_MONTH = 365.25 / 12;

/**
 * Signed drift as months + days rather than a decimal. "+0.71 months" is
 * hard to feel; "+22 days" isn't. Rounding up to a whole month is carried
 * properly (29.9 days never renders as "0 months 30 days").
 */
function formatDrift(totalMonths: number): string {
  const sign = totalMonths < 0 ? '−' : '+';
  const abs = Math.abs(totalMonths);
  let months = Math.floor(abs);
  let days = Math.round((abs - months) * DAYS_PER_MONTH);
  if (days >= Math.round(DAYS_PER_MONTH)) {
    months += 1;
    days = 0;
  }
  if (months === 0 && days === 0) return 'none';
  const parts: string[] = [];
  if (months > 0) parts.push(`${months} month${months === 1 ? '' : 's'}`);
  if (days > 0) parts.push(`${days} day${days === 1 ? '' : 's'}`);
  return sign + ' ' + parts.join(' ');
}

/** Horizon as years + whole months. Exact, since it's already quantized. */
function formatHorizon(years: number): string {
  const totalMonths = Math.round(years * 12);
  const y = Math.floor(totalMonths / 12);
  const m = totalMonths % 12;
  if (m === 0) return `${y} years`;
  return `${y} yrs ${m} mo`;
}

function Micro({ children }: { children: React.ReactNode }) {
  return <div className="font-body text-[10px] uppercase tracking-[0.18em] text-white/40">{children}</div>;
}

interface OfficialGoals {
  fire: {
    targetNominal: number;
    yearsToTarget: number;
    requiredMonthly: number;
    netNewInvestingNeeded: number;
    accumulatedToday: { market: number; fixedIncome: number; total: number };
    marketPortfolioFutureValue: number;
    marketPortfolioIsLive: boolean;
    fixedIncomeIsLive: boolean;
    fixedIncomeFutureValue: number;
  };
  house: { targetNominal: number; yearsToTarget: number; isSoftTarget: boolean; fundedFromFireCorpus: boolean };
  marriage: { targetNominalLow: number; targetNominalHigh: number; targetNominalFunded: number; yearsToTarget: number; fundedFromFireCorpus: boolean };
  totalRequiredMonthly: number;
}

interface CustomGoalEval {
  goal: { id: string; name: string; targetToday: number; horizonYears: number };
  targetNominal: number;
  requiredMonthlyContribution: number;
  headroomAvailable: number;
  achievable: boolean;
  shortfallPerMonth: number;
  fireImpact: { extraYearsNeeded: number | null; newYearsToRetirement: number | null } | null;
}

interface MonthlyRecord {
  id: string;
  year: number;
  month: number;
  actualAmount: number;
  requiredAmount: number;
  /** actual - required. Positive = surplus, negative = shortfall. */
  deviation: number;
}

interface MonthlyStatus {
  record: MonthlyRecord | null;
  /** 🔴 THE requirement — already surplus-adjusted by the server. Displayed
   *  everywhere; never inflated by a past shortfall. */
  requiredAmount: number;
  /** What it was reduced FROM. Caption only — never rendered as a rival figure. */
  baselineRequiredAmount: number;
  shortfall: number;
  cumulativeDeviation: number;
  baselineFireYears: number;
  /** baseline, shifted OUT in whole months only. Never earlier than baseline. */
  effectiveFireYears: number;
  /** Unquantized drift in months — what's accumulating but not yet applied. */
  pendingShiftMonths: number;
  elapsedYears: number;
  remainingYears: number;
  /** Fixed target date. The plan length alone can't show the clock moving. */
  retirementDate: string;
  /** Net ₹ invested above plan and not yet confirmed in the ledger. 0 when behind. */
  cumulativeSurplus: number;
  /** baselineRequiredAmount − requiredAmount. 0 when there is no surplus. */
  requiredReduction: number;
  monthsRecorded: number;
  /** False when the portfolio read failed — the requirement is then overstated. */
  balancesAreLive: boolean;
  recordsError: string | null;
}

interface GoalsResponse {
  monthlyPool: number;
  officialGoals: OfficialGoals;
  customGoals: CustomGoalEval[];
  customGoalsError: string | null;
}

export default function GoalsPage() {
  const { user, loading } = useAuth();
  const router = useRouter();

  // 🔴 Hide-amounts toggle (shared across Horizon, Goals and Holdings). Every
  // rupee figure on this page formats through `inr`, so shadowing it here masks
  // them all while percentages stay visible. Declared with the other hooks,
  // ABOVE any early return — a hook placed after one broke this page before.
  const [amountsHidden, toggleAmounts] = useHideAmounts();
  const inr = (n: number) => (amountsHidden ? MASK : formatInr(n));

  // The monthly pool is NOT editable here — it lives on /investments (one
  // number, one source of truth, per the user's explicit request) and
  // arrives via a `?monthly=` query param on the link that brought us here.
  // null until resolved, so the data-fetch effect below knows not to fire
  // with a wrong default before the URL has been read.
  const [pool, setPoolValue] = useState<number | null>(null);
  const [data, setData] = useState<GoalsResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [targetToday, setTargetToday] = useState('');
  const [horizonYears, setHorizonYears] = useState('');

  // This month's actual-vs-required tracking. Uses the REAL current
  // year/month — no month switcher, since the whole point is "what am I
  // doing right now", same immediacy as the pool amount itself. Captured
  // once via useState so it's a stable reference across re-renders — a
  // plain `new Date()` here would be a new object every render, which
  // either has to be excluded from dependency arrays (dishonestly) or
  // would redefine every callback that uses it on every render.
  const [now] = useState(() => new Date());
  const [monthly, setMonthly] = useState<MonthlyStatus | null>(null);

  useEffect(() => {
    if (!loading && !user) {
      toast.error('Please log in to continue.');
      offlineSafeNavigate(router, '/', { replace: true });
      return;
    }
    if (!loading && user && user.role !== 'admin') {
      toast.error('You do not have permission to view this page.');
      offlineSafeNavigate(router, '/controller?reason=unauthorized', { replace: true });
      return;
    }
    if (!loading && user && !hasInvestmentsAccess(user)) {
      toast.error('Investment Horizon access is required. Ask the Admin to grant it in Access Control.');
      offlineSafeNavigate(router, '/controller?reason=restricted', { replace: true });
    }
  }, [user, loading, router]);

  // Reads `?monthly=` from the URL, same location-based approach used for
  // the OAuth callback flag on /investments — avoids useSearchParams()
  // forcing a Suspense boundary, and this only needs to run once on mount.
  //
  // Source order, most authoritative first:
  //   1. `?monthly=` — you arrived from the plan with an explicit amount
  //   2. the SAVED contribution for this month — a recorded decision, not a guess
  //   3. INITIAL_POOL — a bare default, and the only invented number here
  //
  // 🔴 (2) exists because landing on this page directly (bookmark, refresh,
  // nav) previously fell straight to ₹70,000 regardless of what the user had
  // actually planned or saved — so the whole page's headroom arithmetic ran on
  // a placeholder while a real figure sat in the contribution ledger.
  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get('monthly');
    const parsed = raw !== null ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed >= 0) {
      queueMicrotask(() => setPoolValue(parsed));
      return;
    }
    let cancelled = false;
    (async () => {
      let resolvedFromLedger: number | null = null;
      try {
        const res = await fetch('/api/investments/contributions', { cache: 'no-store' });
        const j = await res.json();
        if (res.ok && Array.isArray(j.records)) {
          const m = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
          const rec = j.records.find((r: { month: string }) => r.month === m);
          if (rec && Number.isFinite(rec.monthlyAmountInr)) resolvedFromLedger = rec.monthlyAmountInr;
        }
      } catch {
        // Falls through to the default below.
      }
      if (!cancelled) setPoolValue(resolvedFromLedger ?? INITIAL_POOL);
    })();
    return () => { cancelled = true; };
  }, []);


  const load = useCallback(async (poolAmount: number) => {
    setBusy(true);
    try {
      const res = await fetch(`/api/investments/goals?monthlyPool=${poolAmount}`, { cache: 'no-store' });
      setData(await res.json());
    } catch {
      toast.error('Could not load goals.');
    } finally {
      setBusy(false);
    }
  }, []);

  // Fetches once the pool has been resolved from the URL. Deliberately an
  // inline async IIFE rather than calling load() — load() sets `busy`
  // synchronously, and doing that directly inside an effect body trips the
  // set-state-in-effect rule (see PROJECT_MEMORY §19 for the same fix on
  // /investments). Depends on user?.email (stable), not user (a new object
  // every 60s whoami poll).
  useEffect(() => {
    if (loading || !user || pool === null) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/investments/goals?monthlyPool=${pool}`, { cache: 'no-store' });
        const json = await res.json();
        if (!cancelled) setData(json);
      } catch {
        if (!cancelled) toast.error('Could not load goals.');
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- user?.email is intentional
  }, [loading, user?.email, pool]);

  const addGoal = useCallback(async () => {
    const target = Number(targetToday);
    const years = Number(horizonYears);
    if (!name.trim()) { toast.error('Give the goal a name.'); return; }
    if (!Number.isFinite(target) || target <= 0) { toast.error('Enter a valid target amount.'); return; }
    if (!Number.isFinite(years) || years <= 0) { toast.error('Enter a valid timeline in years.'); return; }

    setAdding(true);
    try {
      const res = await fetch('/api/investments/goals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), targetToday: target, horizonYears: years }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast.error(err.error || 'Could not add the goal.');
        return;
      }
      setName(''); setTargetToday(''); setHorizonYears('');
      await load(pool ?? INITIAL_POOL);
    } catch {
      toast.error('Could not add the goal.');
    } finally {
      setAdding(false);
    }
  }, [name, targetToday, horizonYears, pool, load]);

  const removeGoal = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/investments/goals?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) { toast.error('Could not remove the goal.'); return; }
      await load(pool ?? INITIAL_POOL);
    } catch {
      toast.error('Could not remove the goal.');
    }
  }, [pool, load]);

  const loadMonthlyStatus = useCallback(async () => {
    try {
      const res = await fetch(`/api/investments/goals/monthly?year=${now.getFullYear()}&month=${now.getMonth()}`, { cache: 'no-store' });
      setMonthly(await res.json());
    } catch {
      toast.error('Could not load status for this month.');
    }
  }, [now]);

  // Same pattern as the other mount-fetches on this page: async IIFE, not a
  // direct call to a function that sets state synchronously.
  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/investments/goals/monthly?year=${now.getFullYear()}&month=${now.getMonth()}`, { cache: 'no-store' });
        const json = await res.json();
        if (!cancelled) setMonthly(json);
      } catch {
        // Silent — this section degrades to "not yet recorded" rather than
        // blocking the rest of the page over a status-check failure.
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- user?.email is intentional; `now` is a stable ref
  }, [loading, user?.email, now]);

  // Records the pool amount — the SAME figure entered on /investments. There
  // is deliberately no separate input here: two editable amounts for one
  // concept can silently disagree, which is exactly the duplication the user
  // flagged (twice — see the monthly-pool fix in PROJECT_MEMORY §23).

  if (loading || !user) {
    return (
      <AppShell>
        <div className="flex items-center justify-center h-64">
          <div className="text-navy-500 font-body animate-pulse">Loading…</div>
        </div>
      </AppShell>
    );
  }

  const og = data?.officialGoals;

  // The required figure is PURE COMPUTATION — it must never depend on a
  // Firestore round-trip. The monthly endpoint returns it, but so does the
  // goals endpoint (`totalRequiredMonthly`), and both derive it from the same
  // requiredMonthlyForExistingGoals(). Falling back to the goals endpoint
  // means a flaky monthly-status call can't blank out a number we already
  // know — caught live 2026-08-28, where this rendered as "—" purely because
  // the status call failed.
  const requiredMonthlyAmount =
    monthly?.requiredAmount ?? og?.totalRequiredMonthly ?? null;

  // Live gap between required and what's actually going in this month.
  // Signed: negative = short, positive = ahead. Computed from `pool` rather
  // than the saved record so it updates the moment the amount changes on
  // Investment Horizon, without needing to press Record first.
  // 🔴 WHAT COUNTS AS THIS MONTH'S CONTRIBUTION IS THE RECORDED FIGURE, not the
  // pool. Since 2026-09-05 saving records only the funds the user actually set
  // (rule 67), so the recorded amount is the sum of those rows and the pool is
  // merely the capacity typed at the top of the Horizon page. They are now
  // DIFFERENT NUMBERS BY DESIGN, and the deviation, the drift and the FIRE
  // horizon are all built on the recorded one — so the Gap must be too, or the
  // page shows a gap that disagrees with the drift printed beside it.
  const investedThisMonth = monthly?.record ? monthly.record.actualAmount : null;

  const liveGap =
    requiredMonthlyAmount !== null && investedThisMonth !== null
      ? investedThisMonth - requiredMonthlyAmount
      : null;

  // 🔴 NO LONGER A "WHAT IF". This used to project the horizon from the POOL,
  // previewing what saving that amount would do. Since rule 67 the pool is not
  // what gets saved — only the funds the user sets are — so a preview built on
  // it would forecast a contribution that will not happen. The horizon is now
  // shown from what is actually RECORDED, and moves when a month is saved.
  const projectedCumulative = monthly ? monthly.cumulativeDeviation : null;

  // 🔴 ONE OWNER for the asymmetry (rule 58) — `applyDeviation` is the same
  // function the server calls, so this cannot disagree with the saved figure.
  // Credits no surplus: FIRE comes from the synced ledger alone (rule 62).
  const projectedEffect =
    monthly && projectedCumulative !== null && monthly.baselineRequiredAmount
      ? applyDeviation({
          baselineYears: monthly.baselineFireYears,
          cumulativeDeviation: projectedCumulative,
          requiredMonthly: monthly.baselineRequiredAmount,
          cumulativeSurplus: 0,
          elapsedMonths: monthly.elapsedYears * 12,
        })
      : null;

  const projectedFireYears = projectedEffect?.effectiveFireYears ?? null;

  const isAheadOfPlan = projectedCumulative !== null && projectedCumulative > 0;

  // Unquantized drift for the projection, so the UI can explain WHY the
  // horizon isn't moving yet when the gap is still under a full month.
  const projectedDriftMonths =
    projectedCumulative !== null && requiredMonthlyAmount
      ? -projectedCumulative / requiredMonthlyAmount
      : null;

  return (
    <AppShell>
      <div className="pb-20 md:pb-0">
        <div className="rounded-card bg-navy-900 text-white overflow-hidden">

          {/* Masthead */}
          <div className="px-6 sm:px-8 pt-7 pb-6 border-b border-white/10">
            <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
              <div>
                <div className="h-px w-10 bg-gold-400 mb-4" />
                <nav aria-label="Breadcrumb">
                  <ol className="flex flex-wrap items-center gap-2 font-body text-[10px] uppercase tracking-[0.18em]">
                    {TRAIL.map((crumb) => (
                      <li key={crumb.path} className="flex items-center gap-2">
                        <button
                          onClick={() => offlineSafeNavigate(router, crumb.path)}
                          className="text-white/40 hover:text-white/80 transition-colors"
                        >
                          {crumb.label}
                        </button>
                        <span className="text-white/20" aria-hidden>&rsaquo;</span>
                      </li>
                    ))}
                    <li className="text-white/70" aria-current="page">Goals</li>
                  </ol>
                </nav>
                <div className="flex items-center gap-3 mt-2">
                  <h1 className="font-display text-[28px] sm:text-[34px] font-semibold leading-tight">
                    Life goals &amp; FIRE
                  </h1>
                  <HideAmountsToggle hidden={amountsHidden} onToggle={toggleAmounts} />
                </div>
              </div>
              <button
                onClick={() => offlineSafeNavigate(router, '/investments')}
                className="self-start sm:self-auto px-4 py-2 rounded-full border border-white/15 text-white/70 font-body text-xs hover:border-white/40 hover:text-white transition-colors"
              >
                ← Investment Horizon
              </button>
            </div>
          </div>

          {/* Monthly pool — read-only here. Set on /investments (one number,
              one source of truth, per the user's explicit request); this page
              only reads it via the ?monthly= link that brought us here. */}
          <div className="px-6 sm:px-8 py-6 border-b border-white/10">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <Micro>Total monthly investable pool</Micro>
                <p className="font-body text-xs text-white/40 mt-1 max-w-2xl">
                  What every goal below draws from, in the order they were added — the
                  four life goals first, then custom goals as a waterfall.
                </p>
              </div>
              <button
                onClick={() => load(pool ?? INITIAL_POOL)}
                disabled={busy || pool === null}
                className="shrink-0 px-4 py-2 rounded-lg border border-white/15 text-white/70 font-body text-xs hover:border-white/40 hover:text-white disabled:opacity-40 transition-colors"
              >
                {busy ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>
            <div className="flex items-baseline gap-2 mt-3">
              <span className="font-display text-2xl font-semibold tabular-nums">
                {pool === null ? '—' : inr(pool)}
              </span>
              <button
                onClick={() => offlineSafeNavigate(router, '/investments')}
                className="font-body text-xs text-gold-400/80 hover:text-gold-400 transition-colors"
              >
                change on Investment Horizon →
              </button>
            </div>
          </div>

          {/* This month's actual investment — automatic timeline shift */}
          <div className="px-6 sm:px-8 py-6 border-b border-white/10">
            <Micro>{MONTHS[now.getMonth()]} {now.getFullYear()} — actual vs. required</Micro>

            {monthly?.recordsError && (
              <p className="font-body text-xs text-amber-300/80 mt-2 max-w-2xl">{monthly.recordsError}</p>
            )}

            <div className="flex flex-wrap items-end gap-6 mt-3">
              <div>
                <Micro>Required per month</Micro>
                <div className="font-display text-xl font-semibold tabular-nums mt-1">
                  {requiredMonthlyAmount === null ? '—' : inr(requiredMonthlyAmount)}
                </div>
                {/* Being ahead of plan shows up HERE, as a smaller requirement —
                    not as an earlier FIRE date. What it was reduced FROM is a
                    caption, deliberately not a second tile: two numbers both
                    labelled "required per month" is the §66 bug. */}
                {/* An unread portfolio nets nothing off, so this comes out too
                    HIGH. Say so — a plausible wrong number presented as fact is
                    the failure rule 36 exists to prevent. */}
                {monthly && !monthly.balancesAreLive && (
                  <div className="font-body text-[10px] text-amber-300/70 mt-0.5 max-w-[11rem]">
                    Your portfolio could not be read just now, so this is higher than it should be.
                  </div>
                )}
              </div>
              <div>
                <Micro>Invested this month</Micro>
                <div className="font-display text-xl font-semibold tabular-nums mt-1">
                  {investedThisMonth === null ? '—' : inr(investedThisMonth)}
                </div>
                {investedThisMonth === null && (
                  <div className="font-body text-[10px] text-white/30 mt-0.5 max-w-[11rem]">
                    Nothing saved yet this month
                  </div>
                )}
              </div>
              <div>
                <Micro>Gap</Micro>
                <div className={`font-display text-xl font-semibold tabular-nums mt-1 ${
                  liveGap === null ? 'text-white' : liveGap < 0 ? 'text-amber-300' : liveGap > 0 ? 'text-emerald-300' : 'text-white'
                }`}>
                  {liveGap === null ? '—' : liveGap === 0 ? 'on target' : `${liveGap < 0 ? '−' : '+'}${inr(Math.abs(liveGap))}`}
                </div>
              </div>

              {/* 🔴 The "Record this month" button was REMOVED. It logged the
                  same figure that Investment Horizon's "Save this month"
                  already stores, so the month could be recorded twice, or —
                  worse — saved but never recorded, leaving the FIRE date
                  drifting as though nothing had been invested. Saving the plan
                  now writes both records. This shows the state instead. */}
              <div className="text-right">
                {monthly?.record ? (
                  <div className="font-body text-[11px] text-emerald-300/80">
                    Recorded for this month
                  </div>
                ) : (
                  <div className="font-body text-[11px] text-white/35 max-w-[13rem]">
                    Not recorded yet — press{' '}
                    <span className="text-white/55">Save this month</span> on Investment Horizon and
                    it lands here.
                  </div>
                )}
              </div>
            </div>

            {/* 🔴 THIS LINE USED TO SAY "recorded as ₹80,000; press Update to
                record ₹70,000 instead" — wrong twice over. There IS no Update
                button (the "Record this month" button was removed as a
                duplicate of Save, §67), so it named an action that could not be
                taken. And it compared the RECORDED amount against the POOL,
                which since rule 67 are deliberately different things: the
                recorded figure is the sum of the funds actually set, the pool is
                the capacity typed at the top of Horizon. It therefore fired
                almost always, reporting a mismatch that was not one. */}
            <p className="font-body text-[11px] text-white/35 mt-3">
              {investedThisMonth === null ? (
                <>Set amounts against the funds you invested in on Investment Horizon and save — they land here.</>
              ) : (
                <>The sum of the funds you set and saved on Investment Horizon. Save again to change it.</>
              )}
              {' '}
              <button
                onClick={() => offlineSafeNavigate(router, '/investments')}
                className="text-gold-400/80 hover:text-gold-400 transition-colors"
              >
                Open Investment Horizon
              </button>
              {pool !== null && (
                <span className="text-white/25"> · monthly capacity {inr(pool)}</span>
              )}
            </p>

            {/* This month's own gap — informational only until the month closes. */}
            {monthly?.record && monthly.record.deviation !== 0 && (
              <div className={`mt-4 rounded-lg border px-4 py-3 ${
                monthly.record.deviation < 0
                  ? 'border-amber-400/30 bg-amber-400/5'
                  : 'border-emerald-400/30 bg-emerald-400/5'
              }`}>
                <div className={`font-body text-sm ${monthly.record.deviation < 0 ? 'text-amber-200' : 'text-emerald-200'}`}>
                  {monthly.record.deviation < 0 ? (
                    <>Short by <span className="font-semibold tabular-nums">{inr(Math.abs(monthly.record.deviation))}</span> this month.</>
                  ) : (
                    <>Ahead by <span className="font-semibold tabular-nums">{inr(monthly.record.deviation)}</span> this month.</>
                  )}
                </div>
              </div>
            )}

            {/* FIRE horizon. Moves in WHOLE MONTHS only — sub-month drift is
                shown but not applied, so the date never jitters over a small
                gap. And it moves in ONE direction: falling behind pushes it
                out, getting ahead does NOT pull it in (user, 2026-09-03) —
                being ahead shows up as the lower "Required after surplus"
                figure above instead. */}
            {monthly && (
              <div className="mt-4 pt-4 border-t border-white/10">
                <div className="flex flex-wrap items-start gap-x-10 gap-y-4">
                  <div>
                    <Micro>FIRE horizon</Micro>
                    <div className="flex items-baseline gap-2 mt-1">
                      <span className={`font-display text-lg font-semibold tabular-nums ${
                        projectedFireYears !== null && projectedFireYears > monthly.baselineFireYears
                          ? 'text-amber-300'
                          : 'text-white'
                      }`}>
                        {formatHorizon(
                          (projectedFireYears ?? monthly.effectiveFireYears) - monthly.elapsedYears,
                        )} left
                      </span>
                      {(() => {
                        const shown = projectedFireYears ?? monthly.effectiveFireYears;
                        // Never negative — the floor in applyDeviation() means
                        // a surplus cannot bring this date forward.
                        const deltaMonths = Math.round((shown - monthly.baselineFireYears) * 12);
                        if (deltaMonths <= 0) {
                          // "Held at" only when a surplus is actively being
                          // absorbed — that is a deliberate floor. Otherwise
                          // the date simply has not moved, and saying it was
                          // "held" would imply an intervention that did not
                          // happen.
                          return (
                            <span className="font-body text-xs text-emerald-300">
                              {isAheadOfPlan ? 'held at' : 'on'} the{' '}
                              {monthly.baselineFireYears}-year target
                            </span>
                          );
                        }
                        return (
                          <span className="font-body text-xs text-amber-300">
                            +{deltaMonths} month{deltaMonths === 1 ? '' : 's'}
                            {' '}vs the {monthly.baselineFireYears}-year target
                          </span>
                        );
                      })()}
                    </div>
                    {/* 🔴 THE DATE, SHOWN. The horizon used to read a flat
                        "15 years" forever because nothing decremented it; naming
                        the target date is what makes a standing clock visible. */}
                    <p className="font-body text-[11px] text-white/35 mt-1 max-w-xs">
                      Target {new Date(monthly.retirementDate + 'T00:00:00Z').toLocaleDateString('en-IN', {
                        month: 'short', year: 'numeric', timeZone: 'UTC',
                      })}
                      {/* Only once a whole month has actually been served —
                          `formatHorizon` rounds to months, so anything less
                          rendered as the meaningless "0 years served". */}
                      {monthly.elapsedYears >= 1 / 12 && ` · ${formatHorizon(monthly.elapsedYears)} served`}
                      {isAheadOfPlan && '. Ahead of plan — the requirement falls once the money shows up in a sync.'}
                    </p>
                  </div>

                  {/* 🔴 A NEGATIVE DAY-COUNT WAS MEANINGLESS HERE. When ahead
                      of plan the date does not move in, so rendering
                      "− 1 month 25 days" described a shift that never happens.
                      Ahead and behind are now genuinely different readouts, not
                      one number with a sign. */}
                  {isAheadOfPlan ? (
                    <div>
                      <Micro>Invested above plan</Micro>
                      <div className="font-display text-lg font-semibold tabular-nums mt-1 text-emerald-300">
                        {inr(projectedCumulative ?? 0)}
                      </div>
                      <p className="font-body text-[11px] text-white/35 mt-1 max-w-xs">
                        {monthly.monthsRecorded > 0 && (
                          <>Running total across {monthly.monthsRecorded} recorded month{monthly.monthsRecorded === 1 ? '' : 's'}. </>
                        )}
                        {/* 🔴 Says WHEN it will count, and does not promise a
                            figure. Saving is an intention; the requirement is a
                            function of the synced ledger alone, so the drop
                            arrives with the sync — not with the keystroke. */}
                        Lowers the requirement once it appears in an INDmoney sync — not
                        before, and it never brings the FIRE date forward.
                      </p>
                    </div>
                  ) : projectedDriftMonths !== null ? (
                    <div>
                      <Micro>Accumulated drift</Micro>
                      <div className={`font-display text-lg font-semibold tabular-nums mt-1 ${
                        projectedDriftMonths > 0 ? 'text-amber-300' : 'text-white'
                      }`}>
                        {formatDrift(projectedDriftMonths)}
                      </div>
                      <p className="font-body text-[11px] text-white/35 mt-1 max-w-xs">
                        {monthly.monthsRecorded > 0 && (
                          <>Running total across {monthly.monthsRecorded} recorded month{monthly.monthsRecorded === 1 ? '' : 's'}. </>
                        )}
                        {projectedDriftMonths < 1
                          ? 'Under a full month, so the date has not moved yet — this carries into next month rather than resetting.'
                          : 'Applied in whole months; the leftover fraction carries forward, never lost.'}
                      </p>
                    </div>
                  ) : null}
                </div>
              </div>
            )}
          </div>

          {/* Official goals */}
          {og && (
            <div className="px-6 sm:px-8 py-6 border-b border-white/10">
              <Micro>The four life goals</Micro>
              <div className="overflow-x-auto mt-4">
                <table className="w-full font-body text-sm">
                  <thead>
                    <tr className="border-b border-white/10">
                      <th className="text-left  font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5">Goal</th>
                      <th className="text-right font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5">Target</th>
                      <th className="hidden sm:table-cell text-right font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5">Years</th>
                      <th className="text-right font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5">Required / mo</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="border-b border-white/[0.06]">
                      <td className="py-3">
                        <div className="font-display font-semibold text-gold-400">FIRE / Retirement</div>
                        <div className="text-white/35 text-xs mt-0.5">
                          the whole allocation — education, house and marriage are funded from it
                        </div>
                        <div className="sm:hidden text-white/30 text-xs mt-0.5">{og.fire.yearsToTarget} years</div>
                      </td>
                      <td className="py-3 text-right tabular-nums">{inr(og.fire.targetNominal)}</td>
                      <td className="hidden sm:table-cell py-3 text-right tabular-nums text-white/60">{og.fire.yearsToTarget}</td>
                      {/* The SAME figure as the tracker above — including the
                          provisional preview. Letting this table keep the
                          unreduced number while the tracker showed the reduced
                          one would put two "required per month" values on one
                          screen, which is precisely §66. */}
                      <td className="py-3 text-right tabular-nums">{inr(og.fire.requiredMonthly)}</td>
                    </tr>
                    <tr className="border-b border-white/[0.06]">
                      <td className="py-3">
                        <div className="font-display text-white/75 pl-4">↳ Own house</div>
                        {og.house.isSoftTarget && <div className="text-white/35 text-xs mt-0.5 pl-4">soft target</div>}
                        <div className="sm:hidden text-white/30 text-xs mt-0.5 pl-4">{og.house.yearsToTarget} years</div>
                      </td>
                      <td className="py-3 text-right tabular-nums text-white/75">{inr(og.house.targetNominal)}</td>
                      <td className="hidden sm:table-cell py-3 text-right tabular-nums text-white/60">{og.house.yearsToTarget}</td>
                      {/* No separate monthly: this is drawn from the corpus
                          above, so a figure here would be the same money
                          counted twice. */}
                      <td className="py-3 text-right font-body text-[11px] text-white/30">within FIRE</td>
                    </tr>
                    <tr>
                      <td className="py-3"><div className="font-display text-white/75 pl-4">↳ Daughter&apos;s marriage</div>
                        <div className="sm:hidden text-white/30 text-xs mt-0.5 pl-4">{og.marriage.yearsToTarget} years</div></td>
                      <td className="py-3 text-right tabular-nums text-white/75">
                        {inr(og.marriage.targetNominalFunded)}
                        <div className="text-white/30 text-[10px] font-body mt-0.5">
                          midpoint of {inr(og.marriage.targetNominalLow)}–{inr(og.marriage.targetNominalHigh)}
                        </div>
                      </td>
                      <td className="hidden sm:table-cell py-3 text-right tabular-nums text-white/60">{og.marriage.yearsToTarget}</td>
                      <td className="py-3 text-right font-body text-[11px] text-white/30">within FIRE</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              {/* ── What is already accumulated ──────────────────────────
                  Previously absent, which meant the required SIP was quoted as
                  though nothing were invested — while fixed income WAS being
                  netted off. One leg counted, the other ignored. */}
              <div className="mt-4 pt-4 border-t border-white/10">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <span className="font-body text-xs text-white/40">Accumulated so far</span>
                  <span className="font-display text-lg font-semibold tabular-nums text-emerald-300">
                    {inr(og.fire.accumulatedToday.total)}
                  </span>
                </div>
                <div className="font-body text-[11px] text-white/30 mt-1 leading-relaxed">
                  {inr(og.fire.accumulatedToday.market)} in the market ·{' '}
                  {inr(og.fire.accumulatedToday.fixedIncome)} in fixed income
                  {' '}· grows to {inr(og.fire.marketPortfolioFutureValue + og.fire.fixedIncomeFutureValue)} by
                  year {og.fire.yearsToTarget}, which is already deducted below.
                  {!og.fire.marketPortfolioIsLive && (
                    <span className="text-amber-300/80">
                      {' '}Holdings could not be read, so nothing is deducted for them — the figure
                      below is higher than it should be.
                    </span>
                  )}
                  {/* A failed read must not look like a genuine zero. */}
                  {!og.fire.fixedIncomeIsLive && (
                    <span className="text-amber-300/80">
                      {' '}Your fixed-income ledger could not be read, so it counts as nil here.
                    </span>
                  )}
                  {og.fire.fixedIncomeIsLive && og.fire.accumulatedToday.fixedIncome === 0 && (
                    <span className="text-white/25">
                      {' '}Nothing is recorded under fixed income — add FD, RD, PPF or EPF on the
                      Holdings page and it will count here.
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 mt-3">
                  <span className="font-body text-xs text-white/40">Still to be funded</span>
                  <span className="font-display text-sm tabular-nums text-white/70">
                    {inr(og.fire.netNewInvestingNeeded)}
                  </span>
                </div>
              </div>

              <div className="mt-3 pt-3 border-t border-white/10 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <span className="font-body text-xs text-white/40">Required, all goals combined</span>
                <span className="font-display text-lg font-semibold tabular-nums">{inr(og.totalRequiredMonthly)}/mo</span>
              </div>
            </div>
          )}

          {/* Custom goals */}
          <div className="px-6 sm:px-8 py-6 border-b border-white/10">
            <Micro>Custom goals — car, bike, anything else</Micro>
            <p className="font-body text-xs text-white/40 mt-1 max-w-2xl">
              Added in order, funded in order. Each one is checked against what&apos;s left
              of the pool after the four goals above and every custom goal ahead of it.
            </p>

            {data?.customGoalsError && (
              <div className="mt-4 rounded-lg border border-amber-400/30 bg-amber-400/5 px-4 py-3 font-body text-xs text-amber-300/90">
                {data.customGoalsError}
              </div>
            )}

            {data && data.customGoals.length > 0 && (
              <div className="mt-4 space-y-3">
                {data.customGoals.map((c) => (
                  <div key={c.goal.id} className="rounded-lg border border-white/10 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-display font-semibold">{c.goal.name}</span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide ${
                              c.achievable ? 'bg-emerald-400/15 text-emerald-300' : 'bg-amber-400/15 text-amber-300'
                            }`}
                          >
                            {c.achievable ? 'Achievable' : 'Not achievable'}
                          </span>
                        </div>
                        <div className="text-white/40 text-xs mt-1">
                          {inr(c.goal.targetToday)} today · {c.goal.horizonYears}yr · needs {inr(c.requiredMonthlyContribution)}/mo
                        </div>
                      </div>
                      <button
                        onClick={() => removeGoal(c.goal.id)}
                        className="text-white/30 hover:text-red-300 font-body text-xs transition-colors"
                      >
                        Remove
                      </button>
                    </div>
                    {c.achievable ? (
                      <div className="mt-2 font-body text-xs text-emerald-300/80">
                        Fits within the pool — FIRE date and corpus are unaffected.
                      </div>
                    ) : (
                      <div className="mt-2 font-body text-xs text-amber-300/80">
                        Short by {inr(c.shortfallPerMonth)}/mo.{' '}
                        {c.fireImpact?.extraYearsNeeded != null
                          ? `Funding it fully would push FIRE back ~${c.fireImpact.extraYearsNeeded} year${c.fireImpact.extraYearsNeeded === 1 ? '' : 's'} (to year ${c.fireImpact.newYearsToRetirement}).`
                          : 'Funding it fully would delay FIRE by more than the model checks for — this is a bigger trade-off than a small delay.'}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Add form */}
            <div className="mt-5 pt-5 border-t border-white/10 flex flex-wrap items-end gap-3">
              <div>
                <Micro>Name</Micro>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Car"
                  className="mt-1.5 w-40 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 font-body text-sm outline-none focus:border-gold-400/60"
                />
              </div>
              <div>
                <Micro>Target today (₹)</Micro>
                <input
                  type="number"
                  min={0}
                  value={targetToday}
                  onChange={(e) => setTargetToday(e.target.value)}
                  placeholder="1500000"
                  className="mt-1.5 w-36 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 font-body text-sm tabular-nums outline-none focus:border-gold-400/60"
                />
              </div>
              <div>
                <Micro>Timeline (years)</Micro>
                <input
                  type="number"
                  min={0}
                  value={horizonYears}
                  onChange={(e) => setHorizonYears(e.target.value)}
                  placeholder="2"
                  className="mt-1.5 w-24 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 font-body text-sm tabular-nums outline-none focus:border-gold-400/60"
                />
              </div>
              <button
                onClick={addGoal}
                disabled={adding}
                className="px-5 py-2 rounded-lg bg-gold-400 text-navy-900 font-body text-sm font-semibold hover:bg-gold-500 disabled:opacity-40 transition-colors"
              >
                {adding ? 'Adding…' : 'Add goal'}
              </button>
            </div>
          </div>

          {/* Standing disclaimer */}
          <div className="px-6 sm:px-8 py-5 font-body text-[11px] text-white/30 leading-relaxed">
            Achievability is estimated against a flat assumed return (11%/yr) and each
            goal&apos;s stated inflation rate — not a guarantee. This page records and
            suggests; it never transacts. FIRE-delay estimates are a simplification, not a
            full retirement-drawdown simulation — see the Investment Horizon disclaimer.
          </div>

        </div>
      </div>
    </AppShell>
  );
}
