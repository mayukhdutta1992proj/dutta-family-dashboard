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

import { redistribute, rescaleBuckets } from '../../src/lib/investments/manualSplit';
import { reconcileContribution, reconcileState, monthKey } from '../../src/lib/investments/contributions';
import type { ContributionRecord } from '../../src/lib/investments/contributions';
import {
  calculateFireCorpus,
  foldedGoalWithdrawals,
  requiredMonthlyForExistingGoals,
  GOALS_CONFIG_2026_08_28 as CONFIG,
} from '../../src/lib/investments/goals';
import { classifyScheme, planIndiaContribution } from '../../src/lib/investments/indiaAllocation';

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
