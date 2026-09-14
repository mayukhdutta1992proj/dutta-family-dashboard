// tests/unit/investments.test.mts
//
// Unit tests for the PURE investment logic — no Firestore, no network.
// Run with `npm run test:unit`.
//
// Uses Node's built-in test runner via tsx, so this adds NO dependency.
//
// 🔴 WHY THIS EXISTS. Every module tested here produces a rupee figure the user
// acts on, and its failure mode is a plausible WRONG NUMBER rather than a
// crash — a tax verdict, a required SIP, a contribution split. Those are the
// bugs that do not announce themselves. Until now the entire feature had zero
// automated coverage and every check was manual.
//
// Cases are drawn from real incidents recorded in PROJECT_MEMORY, so a
// regression reintroduces a bug we have already paid for once.

import test from 'node:test';
import assert from 'node:assert/strict';

import { redistribute, rescaleBuckets, allocateAcrossSleeves } from '../../src/lib/investments/manualSplit';
import { reconcileContribution, reconcileState, monthKey, mergeContributionRows, committedThisMonth } from '../../src/lib/investments/contributions';
import type { ContributionRecord } from '../../src/lib/investments/contributions';
import {
  applyDeviation,
  calculateFireCorpus,
  foldedGoalWithdrawals,
  futureValueOfSip,
  requiredMonthlyForExistingGoals,
  elapsedPlanYears,
  retirementDateIso,
  GOALS_CONFIG_2026_08_28 as CONFIG,
} from '../../src/lib/investments/goals';
import { classifyScheme, planIndiaContribution } from '../../src/lib/investments/indiaAllocation';
import { planUsContribution } from '../../src/lib/investments/usAllocation';
import { isValidHoldingKey, splitValueChange, findRekeyedTwin } from '../../src/lib/investments/holdings';
import { MASK, formatInr } from '../../src/components/investments/AmountPrivacy';

// ── manualSplit ─────────────────────────────────────────────────────────────

test('redistribute: an override re-splits the rest and the total never moves', () => {
  const rows = [
    { key: 'a', suggestedInr: 50 },
    { key: 'b', suggestedInr: 30 },
    { key: 'c', suggestedInr: 15 },
    { key: 'd', suggestedInr: 5 },
  ];
  const r = redistribute({ rows, totalInr: 100, pinned: { a: 55 } });
  assert.equal(r.rows.reduce((s, x) => s + x.amountInr, 0), 100, 'rows must sum to the sleeve exactly');
  assert.equal(r.rows.find((x) => x.key === 'a')!.amountInr, 55);
  assert.ok(r.rows.find((x) => x.key === 'a')!.pinned);
});

test('redistribute: the sleeve total is a hard ceiling', () => {
  const rows = [{ key: 'a', suggestedInr: 50 }, { key: 'b', suggestedInr: 50 }];
  const over = redistribute({ rows, totalInr: 100, pinned: { a: 150 } });
  assert.equal(over.rows.reduce((s, x) => s + x.amountInr, 0), 100);
  assert.equal(over.rows.find((x) => x.key === 'a')!.amountInr, 100, 'clamped to the sleeve');
  assert.ok(over.saturated);

  // Two pins that TOGETHER exceed the sleeve must clamp cumulatively — without
  // this, 80 + 40 against a 100 sleeve produced rows summing to 120.
  const two = redistribute({ rows, totalInr: 100, pinned: { a: 80, b: 40 } });
  assert.equal(two.rows.reduce((s, x) => s + x.amountInr, 0), 100);
});

test('redistribute: zero suggested weights fall back to an even split, never NaN', () => {
  const r = redistribute({
    rows: [{ key: 'a', suggestedInr: 0 }, { key: 'b', suggestedInr: 0 }],
    totalInr: 100,
    pinned: {},
  });
  assert.ok(r.rows.every((x) => Number.isFinite(x.amountInr)));
  assert.equal(r.rows.reduce((s, x) => s + x.amountInr, 0), 100);
});

test('rescaleBuckets: parts always re-sum to the row amount', () => {
  const b = { part1: 2367, part2: 520, part3: 0 };
  for (const to of [2887, 4000, 1000]) {
    const out = rescaleBuckets(b, 2887, to);
    assert.equal(Object.values(out).reduce((s, v) => s + v, 0), to);
  }
  // A row the engine allocated nothing to has no proportion to scale.
  assert.deepEqual(rescaleBuckets({ part1: 0, part2: 0, part3: 0 }, 0, 500), { part1: 0, part2: 0, part3: 0 });
});

// ── reconciliation ──────────────────────────────────────────────────────────

const record = (rows: unknown[], savedAt = '2026-08-01T00:00:00Z'): ContributionRecord =>
  ({ month: '2026-08', savedAt, monthlyAmountInr: 70000, revision: 1, reconciliation: 'unreconciled', rows } as ContributionRecord);

const row = (key: string, amount: number, baseline: number | null, already: number | null = null) =>
  ({ key, schemeName: key, sleeve: 'india', amountInr: amount, source: 'suggested', baselineCostBasisInr: baseline, reconciledAmountInr: already });

test('reconcileContribution: verdicts follow the cost-basis delta', () => {
  const now = new Date('2026-08-30');
  const cases: [string, number, string][] = [
    ['exact',       5999.7 + 11200, 'matched'],
    ['nothing',     5999.7,         'no_movement'],
    ['half',        5999.7 + 5600,  'short'],
    ['more',        5999.7 + 14000, 'over'],
    ['redemption',  1000,           'redemption_suspected'],
  ];
  for (const [label, current, expected] of cases) {
    const r = reconcileContribution({
      record: record([row('A', 11200, 5999.7)]),
      currentCostBasis: new Map([['A', current]]),
      now,
    });
    assert.equal(r.rows[0].verdict, expected, label);
  }
});

test('reconcileContribution: a month is only markable when every row was measured', () => {
  const now = new Date('2026-08-30');
  const ok = reconcileContribution({
    record: record([row('A', 11200, 5999.7)]),
    currentCostBasis: new Map([['A', 5999.7 + 11200]]), now,
  });
  assert.ok(ok.canMarkReconciled);

  // 🔴 An unmeasurable row must BLOCK the stamp — marking it would convert
  // "not checked" into "confirmed", the exact claim the feature prevents.
  for (const [label, base, current] of [['no baseline', null, 9999], ['not in ledger', 5999.7, null]] as const) {
    const r = reconcileContribution({
      record: record([row('A', 11200, base)]),
      currentCostBasis: new Map([['A', current]]), now,
    });
    assert.equal(r.rows[0].verdict, 'cannot_check', label);
    assert.equal(r.canMarkReconciled, false, label);
  }
});

test('reconcileContribution: after re-basing only the outstanding delta is sought', () => {
  const now = new Date('2026-08-30');
  const rebased = 5999.7 + 11200;
  // Already confirmed in full: nothing outstanding.
  const settled = reconcileContribution({
    record: record([row('A', 11200, rebased, 11200)]),
    currentCostBasis: new Map([['A', rebased]]), now,
  });
  assert.equal(settled.rows[0].plannedInr, 0);
  assert.equal(settled.rows[0].verdict, 'matched');

  // Topped up to 15,000 — only the 3,800 delta is outstanding, and it has not
  // landed yet. Without re-basing this reported a phantom "over".
  const toppedUp = reconcileContribution({
    record: record([row('A', 15000, rebased, 11200)]),
    currentCostBasis: new Map([['A', rebased]]), now,
  });
  assert.equal(toppedUp.rows[0].plannedInr, 3800);
  assert.equal(toppedUp.rows[0].verdict, 'no_movement');
});

test('reconcileState: anchors to the LATEST record and never escalates', () => {
  const now = new Date('2026-08-31');
  const days = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();

  assert.equal(reconcileState([], now).level, 'ok', 'nothing saved');
  assert.equal(reconcileState([record([], days(1))], now).level, 'ok', 'inside the settlement window');
  assert.equal(reconcileState([record([], days(5))], now).level, 'due');

  // 🔴 A settled latest month must not surface an old unreconciled one by name.
  const old = { ...record([], days(200)), month: '2026-02' };
  const latest = { ...record([], days(10)), month: '2026-08', reconciliation: 'reconciled' as const };
  const s = reconcileState([old, latest], now);
  assert.equal(s.level, 'ok');
  assert.equal(s.month, null);
  assert.equal(s.olderUnreconciledCount, 1, 'counted, never nagged about');
});

test('monthKey is 1-indexed and zero-padded', () => {
  assert.equal(monthKey(new Date('2026-08-31T12:00:00')), '2026-08');
  assert.equal(monthKey(new Date('2026-01-05T12:00:00')), '2026-01');
});

// ── goals ───────────────────────────────────────────────────────────────────

test('calculateFireCorpus: both accumulated legs are netted, at their own rates', () => {
  const base = { ...CONFIG.fire, existingFixedIncomeToday: 0 };
  const bare = calculateFireCorpus(base);

  const withBoth = calculateFireCorpus({
    ...base,
    existingFixedIncomeToday: 2_000_000,
    existingMarketPortfolioToday: 3_484_049,
    marketGrowthRate: 0.11,
  });
  assert.ok(withBoth.netNewInvestingNeeded < bare.netNewInvestingNeeded, 'savings must reduce what is still needed');
  assert.equal(withBoth.accumulatedToday.total, 2_000_000 + 3_484_049);

  // Separate rates, not a blend (rule 35): 11% vs 6% over the same horizon.
  assert.ok(withBoth.marketPortfolioFutureValue > 3_484_049 * Math.pow(1.06, base.yearsToRetirement));
});

test('calculateFireCorpus: an empty ledger means ZERO, never a stand-in', () => {
  // The config carried a Rs 60L "fallback" that understated the SIP by ~Rs 31,600/mo.
  assert.equal(CONFIG.fire.existingFixedIncomeToday, 0);
  const r = calculateFireCorpus({ ...CONFIG.fire });
  assert.equal(r.fixedIncomeFutureValue, 0);
  assert.equal(r.accumulatedToday.total, 0);
});

test('house and marriage are folded INSIDE the corpus, with no separate SIP', () => {
  const folded = foldedGoalWithdrawals(CONFIG);
  const labels = folded.map((w) => w.label);
  assert.ok(labels.some((l) => /house/i.test(l)));
  assert.ok(labels.some((l) => /marriage/i.test(l)));
  assert.ok(labels.some((l) => /education/i.test(l)));

  // Folding them in RAISES the target — money withdrawn for a house cannot also
  // fund 33x spend.
  const without = calculateFireCorpus(CONFIG.fire);
  const withAll = calculateFireCorpus({ ...CONFIG.fire, additionalLumpWithdrawals: folded });
  assert.ok(withAll.totalCapitalRequired > without.totalCapitalRequired);
});

test('requiredMonthlyForExistingGoals: passing balances lowers the requirement', () => {
  const bare = requiredMonthlyForExistingGoals(CONFIG, 0.11);
  const withBalances = requiredMonthlyForExistingGoals(CONFIG, 0.11, {
    marketPortfolioToday: 3_484_049,
    fixedIncomeToday: 2_000_000,
  });
  assert.ok(withBalances < bare, 'the two routes disagreed on screen when one omitted these');
  assert.ok(Number.isFinite(withBalances) && withBalances > 0);
});

test('applyDeviation: behind plan pushes the date out, ahead of plan never pulls it in', () => {
  const baselineYears = 15;
  const requiredMonthly = 280_000;

  // Behind by two full months of contribution — unchanged behaviour.
  const behind = applyDeviation({
    baselineYears,
    cumulativeDeviation: -requiredMonthly * 2,
    requiredMonthly,
  });
  assert.equal(behind.effectiveFireYears, baselineYears + 2 / 12);
  assert.equal(behind.cumulativeSurplus, 0);
  assert.equal(behind.requiredMonthlyReduction, 0, 'a shortfall must never lower the requirement');

  // 🔴 Ahead by the same amount: the date is FLOORED, not mirrored. Before the
  // 2026-09-03 change this returned baseline − 2 months.
  const ahead = applyDeviation({
    baselineYears,
    cumulativeDeviation: requiredMonthly * 2,
    requiredMonthly,
  });
  assert.equal(ahead.effectiveFireYears, baselineYears, 'a surplus must not bring FIRE forward');
  assert.ok(ahead.rawShiftMonths < 0, 'the signed drift is still reported, just not applied');
  assert.ok(ahead.requiredMonthlyReduction > 0, 'the benefit is taken as a lower requirement');
  assert.ok(ahead.adjustedRequiredMonthly < requiredMonthly);
  assert.ok(ahead.adjustedRequiredMonthly > 0);
});

test('applyDeviation: the reduction is real arithmetic, and sub-month drift still holds the date', () => {
  const baselineYears = 15;
  const requiredMonthly = 100_000;
  const rate = 0.11;

  // A surplus compounded to retirement must buy exactly the capital the
  // requirement drops by — otherwise the smaller SIP does not reach the target.
  const surplus = 500_000;
  const e = applyDeviation({ baselineYears, cumulativeDeviation: surplus, requiredMonthly, annualReturnRate: rate });
  const capitalBefore = futureValueOfSip(requiredMonthly, baselineYears, rate);
  const capitalAfter = futureValueOfSip(e.adjustedRequiredMonthly, baselineYears, rate);
  const surplusAtRetirement = surplus * Math.pow(1 + rate, baselineYears);
  assert.ok(Math.abs((capitalBefore - capitalAfter) - surplusAtRetirement) < 1, 'the two must tie exactly');

  // The whole-month threshold is unchanged in the shortfall direction.
  const tiny = applyDeviation({ baselineYears, cumulativeDeviation: -50_000, requiredMonthly });
  assert.equal(tiny.effectiveFireYears, baselineYears, 'half a month of drift must not move the date');
  assert.ok(tiny.rawShiftMonths > 0 && tiny.rawShiftMonths < 1);

  // No deviation at all changes nothing in either direction.
  const flat = applyDeviation({ baselineYears, cumulativeDeviation: 0, requiredMonthly });
  assert.equal(flat.effectiveFireYears, baselineYears);
  assert.equal(flat.adjustedRequiredMonthly, requiredMonthly);
});

test("applyDeviation: the user's worked example — ₹1,000 in 10 months, ₹500 paid in month one", () => {
  // The specification, in the user's own words (2026-09-03): "if 1000 to reach
  // in 10 month is required coinciding 100 per month, now so then I pay 500 so
  // my remaining per month is 500/9. however my total no of years = 10 remains
  // same." Zero return rate so the arithmetic is exactly theirs.
  const e = applyDeviation({
    baselineYears: 10 / 12,        // ten months
    cumulativeDeviation: 400,      // paid 500 against a 100 requirement
    requiredMonthly: 100,
    annualReturnRate: 0,
    elapsedMonths: 1,              // month one has been served
  });

  assert.equal(e.effectiveFireYears, 10 / 12, 'the total number of months must not change');
  assert.ok(Math.abs(e.adjustedRequiredMonthly - 500 / 9) < 1e-9, '₹500 over the nine months left');

  // 🔴 Dividing by the FULL horizon instead of the remaining months gives ₹60,
  // which is the bug this case exists to catch.
  assert.ok(Math.abs(e.adjustedRequiredMonthly - 60) > 1, 'must not spread over all ten months');
});

test('applyDeviation: paying exactly the requirement leaves it unchanged as months are served', () => {
  // An annuity's payment does not move as its term is served, so a user who is
  // exactly on plan must never see the figure drift month to month.
  for (const elapsed of [0, 1, 6, 60]) {
    const e = applyDeviation({
      baselineYears: 15,
      cumulativeDeviation: 0,
      requiredMonthly: 100_000,
      elapsedMonths: elapsed,
    });
    assert.equal(e.adjustedRequiredMonthly, 100_000, `elapsed ${elapsed}`);
    assert.equal(e.effectiveFireYears, 15, `elapsed ${elapsed}`);
  }
});

test('applyDeviation: only the surplus NOT already in the ledger may be credited', () => {
  const baselineYears = 15;
  const requiredMonthly = 100_000;

  // 🔴 A reconciled month's money sits in `investment_holdings` and has already
  // lowered `requiredMonthly` through the accumulated balances. Crediting it
  // here too would deduct the same rupees twice, so the caller passes only the
  // uncredited part. Same net position, different creditable surplus.
  const full = applyDeviation({ baselineYears, cumulativeDeviation: 600_000, requiredMonthly });
  const partial = applyDeviation({
    baselineYears,
    cumulativeDeviation: 600_000,
    requiredMonthly,
    cumulativeSurplus: 200_000, // ₹4L of it already confirmed in the ledger
  });
  assert.ok(partial.requiredMonthlyReduction < full.requiredMonthlyReduction);
  assert.equal(partial.cumulativeSurplus, 200_000);

  // Crediting nothing must leave the requirement exactly untouched — the
  // fail-safe taken when reconciliation state cannot be read at all.
  const none = applyDeviation({
    baselineYears,
    cumulativeDeviation: 600_000,
    requiredMonthly,
    cumulativeSurplus: 0,
  });
  assert.equal(none.adjustedRequiredMonthly, requiredMonthly);
  assert.equal(none.effectiveFireYears, baselineYears, 'still floored — the date never moves in');
});

// ── India allocation ────────────────────────────────────────────────────────

test('classifyScheme: the traps that produced real misfilings', () => {
  // ELSS first — "Axis Long Term Equity" is ELSS by another name.
  assert.equal(classifyScheme('Axis Long Term Equity Fund'), 'elss');
  assert.equal(classifyScheme('HDFC ELSS Tax Saver'), 'elss');
  // Hybrid BEFORE debt: "Equity & Debt" is hybrid, and was filed as pure debt.
  assert.equal(classifyScheme('ICICI Prudential Equity & Debt Fund'), 'hybrid');
  // Hyphens are real in fund names and once dropped the largest mid-cap holding.
  assert.equal(classifyScheme('HDFC Mid-Cap Opportunities Fund'), 'mid_cap');
  // "Large & Mid" counts as mid — the richer half drives its behaviour.
  assert.equal(classifyScheme('quant Large and Mid Cap Fund'), 'mid_cap');
  assert.equal(classifyScheme('SBI Gold Fund'), 'gold');
});

test('planIndiaContribution: every holding is either funded or explained', () => {
  const holdings = [
    { schemeName: 'A Flexi Cap Fund',  isin: 'INE000000001', folioNo: null, valueInr: 500000 },
    { schemeName: 'B Mid Cap Fund',    isin: 'INE000000002', folioNo: null, valueInr: 900000 },
    { schemeName: 'C ELSS Tax Saver',  isin: 'INE000000003', folioNo: null, valueInr: 400000 },
    { schemeName: 'D Gold Fund',       isin: 'INE000000004', folioNo: null, valueInr: 100000 },
  ];
  const plan = planIndiaContribution({ sleeveInr: 56000, holdings, segmentStanding: {} });

  // 🔴 Six of fifteen funds once vanished with no row and no reason.
  assert.equal(plan.rows.length + plan.excluded.length, holdings.length,
    'every holding must be accounted for');
  assert.equal(plan.warnings.length, 0, 'the self-check must not fire');
  assert.equal(plan.rows.reduce((s, r) => s + r.amountInr, 0), 56000, 'rows sum to the sleeve exactly');
  assert.ok(plan.excluded.every((e) => e.why && e.why.length > 0), 'every exclusion states a reason');
});

// ── Investment Horizon access control ───────────────────────────────────────
//
// 🔴 The one capability an admin role does NOT confer. These tests exist
// because a permission that defaults OPEN, or that an admin picks up
// implicitly, would silently expose the household's whole investment position.

import { effectivePermissions, hasInvestmentsAccess, hasPersonalAccess } from '../../src/lib/permissions';

test('investments access is CLOSED by default, for admins too', () => {
  // A member record with no investments flag at all — i.e. everyone who
  // existed before this shipped.
  for (const role of ['admin', 'member']) {
    const p = effectivePermissions(role, {});
    assert.equal(p.investmentsAccess, false, `${role} must not be granted implicitly`);
    assert.equal(hasInvestmentsAccess(role, p), false, role);
  }
});

test('an admin with full Personal access still has NO investments access', () => {
  // The trap: every other capability follows from the admin role.
  const p = effectivePermissions('admin', { adminPersonalAccess: true });
  assert.equal(hasPersonalAccess('admin', p), true, 'Personal access is implied for admins');
  assert.equal(hasInvestmentsAccess('admin', p), false, 'investments access is NOT');
});

test('an explicit grant is honoured for either role, and revocation sticks', () => {
  for (const role of ['admin', 'member']) {
    const granted = effectivePermissions(role, { investmentsAccess: true });
    assert.equal(hasInvestmentsAccess(role, granted), true, `${role} granted`);

    const revoked = effectivePermissions(role, { investmentsAccess: false });
    assert.equal(hasInvestmentsAccess(role, revoked), false, `${role} revoked`);
  }
});

test('investments access is independent of Personal access in both directions', () => {
  const investOnly = effectivePermissions('member', { sectionAccess: ['others'], investmentsAccess: true });
  assert.equal(hasInvestmentsAccess('member', investOnly), true);
  assert.equal(hasPersonalAccess('member', investOnly), false, 'no Personal section');

  const personalOnly = effectivePermissions('member', { sectionAccess: ['personal'] });
  assert.equal(hasPersonalAccess('member', personalOnly), true);
  assert.equal(hasInvestmentsAccess('member', personalOnly), false, 'Personal must not imply investments');
});

test('a truthy-but-not-true stored value does not grant access', () => {
  // Firestore can hand back anything; only a real `true` counts.
  for (const bad of [1, 'true', 'yes', {}]) {
    const p = effectivePermissions('member', { investmentsAccess: bad as never });
    assert.equal(hasInvestmentsAccess('member', p), false, `value ${JSON.stringify(bad)} must not grant`);
  }
});

// ── Regressions from the strict review (2026-09-01) ─────────────────────────

import { memoWithTtl } from '../../src/lib/investments/marketData';
import { hasInvestmentsAccess as clientHasInvestmentsAccess } from '../../src/contexts/AuthContext';

test('REGRESSION: a cached value cannot be mutated by one caller for another', () => {
  // memoWithTtl handed every caller the SAME object; a `.push()` or `.sort()`
  // in one route silently changed what every other route saw.
  const memo = memoWithTtl(60_000, async () => ['x']);
  return memo().then(async (first) => {
    const second = await memo();
    assert.equal(first, second, 'same reference is the point of a memo');
    assert.ok(Object.isFrozen(first), 'the shared value must be frozen');
    assert.throws(() => (first as string[]).push('MUTATED'), 'mutation must fail loudly');
    assert.deepEqual(await memo(), ['x'], 'cache survives an attempted mutation');
  });
});

test('REGRESSION: an unparseable savedAt is UNKNOWN, never "overdue"', () => {
  const corrupt = {
    month: '2026-08', savedAt: 'not-a-date', monthlyAmountInr: 0,
    revision: 1, reconciliation: 'unreconciled', rows: [],
  } as unknown as ContributionRecord;

  const s = reconcileState([corrupt], new Date('2026-08-31'));
  assert.equal(s.level, 'ok', 'must not nag on a date it cannot read');
  assert.equal(s.daysSinceSaved, null, 'must not report a NaN age');

  const r = reconcileContribution({ record: corrupt, currentCostBasis: new Map(), now: new Date('2026-08-31') });
  assert.ok(Number.isFinite(r.daysSinceSaved), 'no NaN leaks into the result');
  assert.equal(r.tooEarly, true, 'unknown age falls inside the settlement window, claiming nothing');
});

test('REGRESSION: the client sentinel test matches the server\'s', () => {
  // Member names are NOT reserved, so an admin-role member named "Admin" with a
  // real email satisfied the old client check while failing the server's — page
  // shown, then 403 from every route on it.
  const impostor = { name: 'Admin', role: 'admin', email: 'someone@gmail.com' } as never;
  assert.equal(clientHasInvestmentsAccess(impostor), false, 'a real email is not the sentinel');

  const granted = { name: 'Admin', role: 'admin', email: 'someone@gmail.com', investmentsAccess: true } as never;
  assert.equal(clientHasInvestmentsAccess(granted), true, 'but an explicit grant still works');

  for (const sentinel of [
    { name: 'Admin', role: 'admin' },
    { name: 'Admin', role: 'admin', email: 'admin@local' },
  ]) {
    assert.equal(clientHasInvestmentsAccess(sentinel as never), true, 'the real sentinel still passes');
  }
});

test('REGRESSION: currentValue never returns NaN/Infinity and never throws', async () => {
  const { currentValue } = await import('../../src/lib/investments/holdings');
  const navs = { INE1: 10 };

  // A truncated or older-schema Firestore document.
  assert.equal(currentValue({ isin: 'INE1' } as never, navs), null, 'missing units must not throw');
  assert.equal(currentValue({} as never, navs), null, 'empty doc must not throw');

  // 🔴 NaN * nav is NaN and Infinity * nav is Infinity — either would propagate
  // silently into a rupee total shown to the user.
  for (const bad of [NaN, Infinity, -Infinity, '100' as unknown as number, null as unknown as number]) {
    const v = currentValue({ isin: 'INE1', units: { value: bad } } as never, navs);
    assert.equal(v, null, `units=${String(bad)} must be unvaluable, not a bogus number`);
  }

  // And the happy path still works, through both valuation sources.
  assert.equal(currentValue({ isin: 'INE1', units: { value: 3 } } as never, navs), 30, 'AMFI NAV');
  assert.equal(
    currentValue({ isin: 'NOPE', units: { value: 3 }, lastPrice: { value: 7 } } as never, navs), 21,
    'falls back to lastPrice (rule 45)',
  );
});

// ── US allocation ───────────────────────────────────────────────────────────

test('planUsContribution: two holdings sharing a NAME stay two rows, keyed correctly', () => {
  // 🔴 REGRESSION. The ledger held every US position twice — once under
  // `US:<investment_code>` and once under `US:<TICKER>` — so "Vanguard S&P 500
  // ETF" named two different rows. Allocation identity was the display name, so
  // `holdings.find(x => x.symbol === ...)` returned the FIRST match for both:
  // one row of every pair carried the OTHER holding's key, and a contribution
  // saved from it would have been recorded against the wrong position. It also
  // produced duplicate React keys, which is how it was noticed at all.
  const plan = planUsContribution({
    monthlyAmountInr: 100_000,
    holdings: [
      { key: 'US:118951', symbol: 'Vanguard S&P 500 ETF', kind: 'etf', valueInr: 9762 },
      { key: 'US:VOO', symbol: 'Vanguard S&P 500 ETF', kind: 'etf', valueInr: 9666 },
      { key: 'US:115382', symbol: 'NVIDIA Corporation', kind: 'stock', valueInr: 8000 },
    ],
    usdInr: 88,
  });

  const keys = plan.rows.map((r) => r.key);
  assert.equal(new Set(keys).size, keys.length, 'every row must carry a DISTINCT ledger key');
  assert.deepEqual([...keys].sort(), ['US:115382', 'US:118951', 'US:VOO']);

  // Each row must resolve to its OWN holding, not whichever shared the name.
  for (const r of plan.rows) {
    assert.ok(r.amountInr >= 0);
    assert.equal(typeof r.key, 'string');
  }
  // The sleeves still add up exactly — identity changed, arithmetic did not.
  const etfSum = plan.rows.filter((r) => r.kind === 'etf').reduce((s, r) => s + r.amountInr, 0);
  assert.equal(etfSum, plan.etfSleeveInr);
});

test('isValidHoldingKey: a US key must be the numeric investment_code, not a ticker', () => {
  // 🔴 REGRESSION. `US:` used to accept any suffix, so the same six positions
  // were written a second time under ticker keys beside their real numeric
  // ones. Firestore ids stayed unique so nothing complained, and the ledger
  // quietly double-counted the entire US sleeve.
  assert.ok(isValidHoldingKey('US:118951'), "INDmoney's investment_code");
  assert.equal(isValidHoldingKey('US:VOO'), false, 'a ticker is not an investment_code');
  assert.equal(isValidHoldingKey('US:AMZN'), false);
  assert.equal(isValidHoldingKey('US:'), false);

  // The other documented forms are untouched.
  assert.ok(isValidHoldingKey('INF179K01BB8'), 'a real ISIN');
  assert.ok(isValidHoldingKey('IN0020200146'), 'the SGB — IN0, not INE/INF');
  assert.ok(isValidHoldingKey('DEMAT:TATASTEEL'), 'HDFC CSV rows carry no ISIN');
  assert.equal(isValidHoldingKey('NOTAKEY'), false);
});

test('the FIRE clock advances: the target date is fixed, the runway shrinks', () => {
  // 🔴 REGRESSION. `yearsToRetirement` was a hardcoded 15 that nothing
  // decremented, so every recalculation assumed a fresh fifteen years. Money
  // already counted as a future SIP instalment was re-counted as a lump with
  // the full horizon to compound, and the requirement decayed ~14% a year with
  // the finish line no closer.
  assert.equal(retirementDateIso(CONFIG), '2041-08-28', 'a fixed date, not "15 years from today"');

  const bare = { ...CONFIG.fire, existingMarketPortfolioToday: 3455017, marketGrowthRate: 0.11 };
  const atStart = calculateFireCorpus({ ...bare, elapsedYears: 0 });
  const fiveYearsIn = calculateFireCorpus({ ...bare, elapsedYears: 5 });

  // The TARGET must not move — it is a nominal sum at a fixed date.
  assert.equal(fiveYearsIn.corpusForSteadySpend, atStart.corpusForSteadySpend);

  // The PROJECTIONS must shrink: less runway left to compound over.
  assert.equal(fiveYearsIn.remainingYears, 10);
  assert.ok(fiveYearsIn.marketPortfolioFutureValue < atStart.marketPortfolioFutureValue);
  assert.ok(fiveYearsIn.netNewInvestingNeeded > atStart.netNewInvestingNeeded);

  // ...so the requirement RISES as time is served, never falls for free.
  const reqAt = (y: number) =>
    requiredMonthlyForExistingGoals(CONFIG, 0.11, { marketPortfolioToday: 3455017, fixedIncomeToday: 6002235 }, y);
  assert.ok(reqAt(5) > reqAt(0), 'five years served must cost more per month, not less');
  assert.ok(reqAt(1) > reqAt(0));

  // Never negative, and never past the plan's own length.
  assert.equal(elapsedPlanYears(CONFIG, '2020-01-01'), 0, 'before the start date');
  assert.equal(elapsedPlanYears(CONFIG, '2099-01-01'), CONFIG.fire.yearsToRetirement, 'clamped');
  assert.equal(elapsedPlanYears(CONFIG, '2031-08-28'), 5, 'exact anniversary');
});

// ── the save merge ──────────────────────────────────────────────────────────

const noBaseline = () => ({ baselineCostBasisInr: null, baselineUnits: null });
const cRow = (key: string, amountInr: number, extra: Record<string, unknown> = {}) =>
  ({ key, schemeName: key, sleeve: 'india', source: 'user_set', amountInr, ...extra } as never);

test('mergeContributionRows: the TOTAL comes from the merged set, not the submission', () => {
  // 🔴 THE REGRESSION THIS FUNCTION WAS EXTRACTED FOR. Save ₹80,000 against one
  // fund, then ₹20,000 against another: the month is ₹1,00,000. Summing only
  // the submission made it ₹20,000 — the rows were right and the header wrong,
  // and the header is what feeds the deviation and the FIRE horizon.
  const first = mergeContributionRows({
    previous: [],
    incoming: [cRow('INF22M001093', 80000)],
    baselineFor: noBaseline,
  });
  assert.equal(first.totalInr, 80000);

  const second = mergeContributionRows({
    previous: first.rows,
    incoming: [cRow('INF179KC1GC8', 20000)],
    baselineFor: noBaseline,
  });
  assert.equal(second.totalInr, 100000, 'the month is the sum of BOTH saves');
  assert.equal(second.rows.length, 2);
  assert.deepEqual(second.added, ['INF179KC1GC8']);
  assert.deepEqual(second.changed, []);

  // And it always equals its own parts — the discrepancy the user spotted.
  assert.equal(second.totalInr, second.rows.reduce((s2, r) => s2 + r.amountInr, 0));
});

test('mergeContributionRows: absence is not disposal', () => {
  const prev = mergeContributionRows({
    previous: [],
    incoming: [cRow('A', 5000), cRow('B', 3000)],
    baselineFor: noBaseline,
  });
  // B is missing from this submission — the engine stopped suggesting it, which
  // is not evidence the user withdrew a contribution they already recorded.
  const next = mergeContributionRows({
    previous: prev.rows,
    incoming: [cRow('A', 7000)],
    baselineFor: noBaseline,
  });
  assert.equal(next.rows.length, 2, 'B must survive');
  assert.equal(next.rows.find((r) => r.key === 'B')!.amountInr, 3000, 'and keep its figure');
  assert.equal(next.totalInr, 10000);
  assert.deepEqual(next.changed, ['A']);
});

test('mergeContributionRows: baselines are captured once and reconciled amounts survive', () => {
  const withBaseline = () => ({ baselineCostBasisInr: 5999.7, baselineUnits: 12.5 });
  const first = mergeContributionRows({
    previous: [],
    incoming: [cRow('A', 11200)],
    baselineFor: withBaseline,
  });
  assert.equal(first.rows[0].baselineCostBasisInr, 5999.7);

  // Reconciliation has since proved 11,200 went in, and the cost basis moved.
  const reconciled = [{ ...first.rows[0], reconciledAmountInr: 11200 }];

  const resave = mergeContributionRows({
    previous: reconciled,
    incoming: [cRow('A', 15000)],
    // The ledger has moved on — a re-save must NOT adopt the new figure.
    baselineFor: () => ({ baselineCostBasisInr: 17199.7, baselineUnits: 40 }),
  });
  assert.equal(resave.rows[0].baselineCostBasisInr, 5999.7, 'a month must not reconcile against itself');
  assert.equal(resave.rows[0].reconciledAmountInr, 11200, 'spreading the incoming row would erase this');
  assert.equal(resave.rows[0].previousAmountInr, 11200, 'the superseded figure is captured');
});

test('mergeContributionRows: an untouched row loses its stale delta, and a no-op changes nothing', () => {
  const first = mergeContributionRows({
    previous: [],
    incoming: [cRow('A', 5000), cRow('B', 3000)],
    baselineFor: noBaseline,
  });
  const edited = mergeContributionRows({
    previous: first.rows,
    incoming: [cRow('A', 6000), cRow('B', 3000)],
    baselineFor: noBaseline,
  });
  assert.equal(edited.rows.find((r) => r.key === 'A')!.previousAmountInr, 5000);

  // B was submitted unchanged, so it is not "changed" and carries no arrow.
  assert.deepEqual(edited.changed, ['A']);
  assert.equal(edited.rows.find((r) => r.key === 'B')!.previousAmountInr ?? null, null);

  // A third save touching only B must clear A's arrow — otherwise the previous
  // save's delta lingers and reads as a change that just happened.
  const third = mergeContributionRows({
    previous: edited.rows,
    incoming: [cRow('B', 4000)],
    baselineFor: noBaseline,
  });
  assert.equal(third.rows.find((r) => r.key === 'A')!.previousAmountInr ?? null, null);
  assert.equal(third.totalInr, 10000);

  // A genuine no-op reports nothing changed, so the caller does not bump the
  // revision or reset the reconciliation state.
  const noop = mergeContributionRows({
    previous: third.rows,
    incoming: [cRow('B', 4000)],
    baselineFor: noBaseline,
  });
  assert.deepEqual(noop.changed, []);
  assert.deepEqual(noop.added, []);
  assert.equal(noop.totalInr, 10000);
});

test('reconciling twice must not swallow money that landed in between', () => {
  // 🔴 Reconciling is repeatable, so the SECOND run must be harmless. It was
  // not: the route re-based every row unconditionally, so a row with nothing
  // outstanding still had its baseline moved to today's cost basis — absorbing
  // an unplanned movement without ever attributing it, and making a later
  // top-up report `no_movement` for money that had genuinely gone in.
  const now = new Date('2026-09-05');
  const settledRow = row('A', 10000, 110000, 10000); // confirmed, re-based

  // Run 2, with ₹5,000 more having landed since. Nothing is outstanding, so the
  // row reports "already confirmed" and — the fix — must NOT be re-based.
  const second = reconcileContribution({
    record: record([settledRow]),
    currentCostBasis: new Map([['A', 115000]]),
    now,
  });
  assert.equal(second.rows[0].plannedInr, 0, 'nothing outstanding');
  assert.equal(second.rows[0].verdict, 'matched');

  // The route re-bases only rows whose plannedInr > 0, so this row keeps
  // baseline 110,000. Raising the plan to 15,000 then finds the real movement.
  const afterTopUp = reconcileContribution({
    record: record([row('A', 15000, 110000, 10000)]),
    currentCostBasis: new Map([['A', 115000]]),
    now,
  });
  assert.equal(afterTopUp.rows[0].plannedInr, 5000);
  assert.equal(afterTopUp.rows[0].verdict, 'matched', 'the 5,000 that landed is seen');

  // Had the second run re-based to 115,000, the same top-up would have read as
  // money that never arrived — the failure this guards.
  const ifRebased = reconcileContribution({
    record: record([row('A', 15000, 115000, 10000)]),
    currentCostBasis: new Map([['A', 115000]]),
    now,
  });
  assert.equal(ifRebased.rows[0].verdict, 'no_movement', 'documents what the bug looked like');
});

// ── value change ────────────────────────────────────────────────────────────

test('splitValueChange: a contribution is NOT a gain', () => {
  // 🔴 THE CASE THIS EXISTS FOR. 100 units at Rs 10 = Rs 1,000. A sync brings in
  // Rs 1,100 of new units at an unchanged Rs 10. A bare value delta reported
  // +Rs 1,100 in green, as though the fund had gained 110%.
  const c = splitValueChange({ valueBefore: 1000, unitsBefore: 100, valueNow: 2100, unitsNow: 210 });
  assert.equal(Math.round(c.priceChangeInr), 0, 'the fund did nothing');
  assert.equal(Math.round(c.newMoneyInr), 1100, 'it was all new money');
  assert.equal(Math.round(c.priceChangePct), 0);
});

test('splitValueChange: price movement alone, with no units changing', () => {
  // 100 units, Rs 10 -> Rs 11. Pure performance, nothing bought.
  const c = splitValueChange({ valueBefore: 1000, unitsBefore: 100, valueNow: 1100, unitsNow: 100 });
  assert.equal(Math.round(c.priceChangeInr), 100);
  assert.equal(Math.round(c.newMoneyInr), 0);
  assert.equal(Math.round(c.priceChangePct), 10);

  // And a fall is reported as a fall, not swallowed.
  const down = splitValueChange({ valueBefore: 1000, unitsBefore: 100, valueNow: 920, unitsNow: 100 });
  assert.equal(Math.round(down.priceChangeInr), -80);
  assert.equal(Math.round(down.priceChangePct), -8);
});

test('splitValueChange: both at once, and the parts always sum to the total', () => {
  // 100 units at Rs 10; buy 50 more; price rises to Rs 12.
  // value 1,000 -> 1,800. Price did 100 x 2 = 200; new money = 50 x 12 = 600.
  const c = splitValueChange({ valueBefore: 1000, unitsBefore: 100, valueNow: 1800, unitsNow: 150 });
  assert.equal(Math.round(c.priceChangeInr), 200);
  assert.equal(Math.round(c.newMoneyInr), 600);
  assert.equal(Math.round(c.priceChangeInr + c.newMoneyInr), 800, 'must reconstruct the total exactly');

  // The invariant holds for arbitrary inputs, including a redemption.
  const cases = [
    { valueBefore: 5000, unitsBefore: 250, valueNow: 3000, unitsNow: 140 },
    { valueBefore: 312678, unitsBefore: 20, valueNow: 318000, unitsNow: 20 },
    { valueBefore: 9762, unitsBefore: 0.1445, valueNow: 9666, unitsNow: 0.1445 },
  ];
  for (const t of cases) {
    const r = splitValueChange(t);
    assert.ok(Math.abs(r.priceChangeInr + r.newMoneyInr - (t.valueNow - t.valueBefore)) < 1e-6);
  }
});

test('splitValueChange: the degenerate edges never divide by zero', () => {
  // Bought since the last mark: nothing was held, so nothing could have moved.
  const opened = splitValueChange({ valueBefore: 0, unitsBefore: 0, valueNow: 5000, unitsNow: 500 });
  assert.equal(opened.priceChangeInr, 0);
  assert.equal(opened.newMoneyInr, 5000);
  assert.equal(opened.priceChangePct, 0, 'no base to take a percentage of');

  // Fully redeemed: the position left; none of that is performance.
  const closed = splitValueChange({ valueBefore: 5000, unitsBefore: 500, valueNow: 0, unitsNow: 0 });
  assert.equal(closed.priceChangeInr, 0);
  assert.equal(closed.newMoneyInr, -5000);

  for (const r of [opened, closed]) {
    assert.ok(Number.isFinite(r.priceChangeInr) && Number.isFinite(r.newMoneyInr) && Number.isFinite(r.priceChangePct));
  }
});

// ── this month's committed money, for the contribution split ────────────────

test('committedThisMonth: money saved but not yet synced counts, money synced does not', () => {
  // 🔴 THE CASE THIS EXISTS FOR. Save ₹80,000 into a fund; the ledger has not
  // moved yet, so the split still sees that fund as underweight and suggests
  // topping it up AGAIN on the next Recalculate.
  const notSynced = committedThisMonth({
    record: record([row('A', 80000, 500000)]),
    currentCostBasis: new Map([['A', 500000]]), // unmoved
  });
  assert.equal(notSynced.notYetInLedgerByKey.get('A'), 80000);
  assert.equal(notSynced.totalNotYetInLedgerInr, 80000);
  assert.equal(notSynced.totalCommittedInr, 80000);

  // 🔴 ...but once it HAS synced the ledger already contains it, and adding it
  // again would count the same rupees twice — the rule 62 trap.
  const synced = committedThisMonth({
    record: record([row('A', 80000, 500000)]),
    currentCostBasis: new Map([['A', 580000]]),
  });
  assert.equal(synced.notYetInLedgerByKey.get('A'), undefined, 'nothing left to add');
  assert.equal(synced.totalNotYetInLedgerInr, 0);
  assert.equal(synced.totalCommittedInr, 80000, 'still committed, just already visible');
});

test('committedThisMonth: a partial arrival leaves only the remainder', () => {
  const half = committedThisMonth({
    record: record([row('A', 80000, 500000)]),
    currentCostBasis: new Map([['A', 530000]]), // ₹30,000 of it landed
  });
  assert.equal(half.notYetInLedgerByKey.get('A'), 50000);
  assert.equal(half.totalNotYetInLedgerInr, 50000);
});

test('committedThisMonth: already-reconciled amounts are excluded, and unmeasurable rows count', () => {
  // Confirmed in full by an earlier reconciliation: it is in the ledger.
  const settled = committedThisMonth({
    record: record([row('A', 80000, 580000, 80000)]),
    currentCostBasis: new Map([['A', 580000]]),
  });
  assert.equal(settled.totalNotYetInLedgerInr, 0);

  // Topped up to ₹95,000 after that: only the ₹15,000 delta is outstanding.
  const toppedUp = committedThisMonth({
    record: record([row('A', 95000, 580000, 80000)]),
    currentCostBasis: new Map([['A', 580000]]),
  });
  assert.equal(toppedUp.notYetInLedgerByKey.get('A'), 15000);

  // 🔴 Unmeasurable rows are treated as NOT yet visible — erring toward showing
  // the fund as funded, so new money goes elsewhere. The opposite assumption
  // would pile more into a fund the user just told us they had topped up.
  for (const [label, base, now] of [['no baseline', null, 9999], ['not in ledger', 500000, null]] as const) {
    const r = committedThisMonth({
      record: record([row('A', 80000, base)]),
      currentCostBasis: new Map([['A', now]]),
    });
    assert.equal(r.notYetInLedgerByKey.get('A'), 80000, label);
  }
});

test('committedThisMonth: no record at all is zero, not a crash', () => {
  const none = committedThisMonth({ record: null, currentCostBasis: new Map() });
  assert.equal(none.totalCommittedInr, 0);
  assert.equal(none.totalNotYetInLedgerInr, 0);
  assert.equal(none.notYetInLedgerByKey.size, 0);
});

// ── sleeve allocation net of the month's existing investment ────────────────

const T = { india: 0.8, us: 0.2 };
const byS = (g: ReturnType<typeof allocateAcrossSleeves<'india' | 'us'>>) =>
  Object.fromEntries(g.map((x) => [x.sleeve, x.amountInr])) as Record<'india' | 'us', number>;

test("allocateAcrossSleeves: the month lands on target, not each instalment", () => {
  // 🔴 THE CASE THIS EXISTS FOR. Rs 1,00,000 already into India, now adding
  // Rs 70,000 at 80/20. Splitting the NEW money 80/20 would end the month at
  // 94% India. The gap to where each sleeve should END sends 36,000 / 34,000.
  const g = allocateAcrossSleeves({
    newAmountInr: 70000,
    targetFractionBySleeve: T,
    alreadyBySleeve: { india: 100000, us: 0 },
  });
  const a = byS(g);
  assert.equal(a.india + a.us, 70000, 'must place exactly the new money');
  assert.equal(a.india, 36000);
  assert.equal(a.us, 34000);

  // And the MONTH ends on the target percentages, which is the actual claim.
  const monthIndia = 100000 + a.india;
  const monthUs = 0 + a.us;
  assert.equal(monthIndia / (monthIndia + monthUs), 0.8);
});

test('allocateAcrossSleeves: with nothing already invested it is the plain target split', () => {
  // The percentages themselves must be untouched — this is the no-op case, and
  // it has to reproduce exactly what the engine did before.
  const a = byS(allocateAcrossSleeves({
    newAmountInr: 70000,
    targetFractionBySleeve: T,
    alreadyBySleeve: { india: 0, us: 0 },
  }));
  assert.equal(a.india, 56000);
  assert.equal(a.us, 14000);
  assert.equal(a.india + a.us, 70000);
});

test('allocateAcrossSleeves: a sleeve already past its share takes nothing more', () => {
  // Rs 2,00,000 into India, adding Rs 20,000. Month total 2,20,000, so India
  // should end at 1,76,000 — it is already 24,000 OVER. New money cannot
  // un-invest that, so it all goes to the sleeve still behind.
  const g = allocateAcrossSleeves({
    newAmountInr: 20000,
    targetFractionBySleeve: T,
    alreadyBySleeve: { india: 200000, us: 0 },
  });
  const a = byS(g);
  assert.equal(a.india, 0);
  assert.equal(a.us, 20000);
  assert.equal(a.india + a.us, 20000, 'never allocates more than was offered');
  assert.equal(g.find((x) => x.sleeve === 'india')!.saturated, true);
});

test('allocateAcrossSleeves: rupees always sum exactly, and the edges are safe', () => {
  // Awkward amounts must still add up — a plan whose parts miss the total is
  // not a plan (same discipline as redistribute()).
  for (const amt of [1, 7, 999, 12345, 70001]) {
    for (const already of [0, 1, 33333, 250000]) {
      const g = allocateAcrossSleeves({
        newAmountInr: amt,
        targetFractionBySleeve: T,
        alreadyBySleeve: { india: already, us: 0 },
      });
      const sum = g.reduce((s2, x) => s2 + x.amountInr, 0);
      assert.equal(sum, amt, `amt ${amt}, already ${already}`);
      assert.ok(g.every((x) => x.amountInr >= 0 && Number.isFinite(x.amountInr)));
    }
  }

  // Nothing to place is zero everywhere, not NaN.
  const none = byS(allocateAcrossSleeves({
    newAmountInr: 0, targetFractionBySleeve: T, alreadyBySleeve: { india: 5000, us: 0 },
  }));
  assert.equal(none.india, 0);
  assert.equal(none.us, 0);
});

test('allocateAcrossSleeves: three sleeves, mirroring india / us_etf / us_stock', () => {
  const t3 = { india: 0.8, us_etf: 0.14, us_stock: 0.06 };
  const g = allocateAcrossSleeves({
    newAmountInr: 70000,
    targetFractionBySleeve: t3,
    alreadyBySleeve: { india: 100000, us_etf: 0, us_stock: 0 },
  });
  const sum = g.reduce((s2, x) => s2 + x.amountInr, 0);
  assert.equal(sum, 70000);
  // Month total 1,70,000: India should end at 1,36,000 (already 1,00,000).
  assert.equal(g.find((x) => x.sleeve === 'india')!.amountInr, 36000);
  // The US halves keep their 14:6 ratio between themselves.
  const etf = g.find((x) => x.sleeve === 'us_etf')!.amountInr;
  const stock = g.find((x) => x.sleeve === 'us_stock')!.amountInr;
  assert.equal(etf + stock, 34000);
  assert.ok(Math.abs(etf / stock - 14 / 6) < 0.01);
});

// ── a provider re-keying vs a genuinely new holding ─────────────────────────

const hRow = (key: string, schemeName: string, form: string) =>
  ({ key, isin: key, schemeName, form, units: { value: 1, source: 'indmoney', asOf: '2026-09-08' },
     folios: [], lots: [], flags: [], conflicts: [] }) as never;

const LEDGER = [
  hRow('US:VOO', 'Vanguard S&P 500 ETF', 'US'),
  hRow('US:QQQ', 'Invesco QQQ Trust, Series 1', 'US'),
  // An INDIAN fund, so the cross-sleeve case below is real rather than a US
  // row wearing an ISIN — the fixture said 'US' at first and the test failed
  // for that reason alone, which is worth keeping honest.
  hRow('INF179K01BB8', 'HDFC Flexi Cap Fund', 'SOA'),
];

test('findRekeyedTwin: a genuinely NEW stock is never blocked', () => {
  // 🔴 THE CASE THE GUARD MUST NOT BREAK. Meta arriving from INDmoney shares
  // its name with nothing held, so it imports normally and reaches both the
  // Holdings page and the Horizon split.
  for (const [key, name] of [
    ['US:META', 'Meta Platforms, Inc.'],
    ['US:AAPL', 'Apple Inc.'],
    ['US:VTI', 'Vanguard Total Stock Market ETF'],
  ] as const) {
    assert.equal(
      findRekeyedTwin({ incomingKey: key, incomingSchemeName: name, form: 'US', ledger: LEDGER }),
      null,
      name,
    );
  }
});

test('findRekeyedTwin: a provider re-keying the SAME holding is caught', () => {
  // INDmoney changed investment_code from a numeric id to a ticker, which is
  // what duplicated the whole US sleeve (rule 75).
  const twin = findRekeyedTwin({
    incomingKey: 'US:118951',
    incomingSchemeName: 'Vanguard S&P 500 ETF',
    form: 'US',
    ledger: LEDGER,
  });
  assert.equal(twin?.key, 'US:VOO');

  // Case and surrounding whitespace must not let it slip through.
  assert.equal(
    findRekeyedTwin({ incomingKey: 'US:1', incomingSchemeName: '  vanguard s&p 500 etf ', form: 'US', ledger: LEDGER })?.key,
    'US:VOO',
  );

  // The SAME key is an update, not a duplicate — it must pass straight through.
  assert.equal(
    findRekeyedTwin({ incomingKey: 'US:VOO', incomingSchemeName: 'Vanguard S&P 500 ETF', form: 'US', ledger: LEDGER }),
    null,
  );
});

test('findRekeyedTwin: it never reaches across sleeves, and an empty name matches nothing', () => {
  // A same-named MF must not be mistaken for a US re-key, and vice versa —
  // the collection is not homogeneous (rule 50).
  assert.equal(
    findRekeyedTwin({ incomingKey: 'US:HDFC', incomingSchemeName: 'HDFC Flexi Cap Fund', form: 'US', ledger: LEDGER }),
    null,
    'an Indian fund of the same name is a different sleeve',
  );
  assert.equal(
    findRekeyedTwin({ incomingKey: 'US:X', incomingSchemeName: '   ', form: 'US', ledger: LEDGER }),
    null,
    'a blank name must not match the first row it sees',
  );
  assert.equal(
    findRekeyedTwin({ incomingKey: 'US:X', incomingSchemeName: 'Meta', form: 'US', ledger: [] }),
    null,
    'an empty ledger',
  );
});

// ── hide amounts ────────────────────────────────────────────────────────────

test('formatInr is the one rupee formatter, and the mask carries no digits', () => {
  // The three investments pages each had their own copy of this before; the
  // hide-amounts toggle depends on every figure going through one place.
  assert.equal(formatInr(100000), '₹1,00,000');
  assert.equal(formatInr(24933.6), '₹24,934');
  assert.equal(formatInr(0), '₹0');
  // A mask that leaked a digit — or its length tracked the amount — would give
  // the figure away to anyone glancing at the screen.
  assert.equal(/[0-9]/.test(MASK), false);
  assert.ok(MASK.length > 0);
});
