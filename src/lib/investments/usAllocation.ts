// src/lib/investments/usAllocation.ts
// ─────────────────────────────────────────────────────────────────────────────
// Splits the monthly contribution's US sleeve across existing holdings.
//
// PURE — no I/O, no Firestore, no fetch. Every input is passed in, so this is
// directly unit-testable and can never silently depend on live state.
//
// METHOD: cash-flow rebalancing. Money is directed at whichever holdings sit
// furthest BELOW their target weight, so the book drifts toward target using
// new money only. Nothing is ever sold — that is what preserves the US 24-month
// LTCG clock (holdings began Aug 2026, so the whole sleeve is build-only until
// ~Aug 2028) and avoids the rebalancing drag documented in PROJECT_MEMORY.
//
// 🔒 Output is a SUGGESTION. Orders are placed by hand in INDmoney. See rule 23.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Target share of the TOTAL monthly contribution that goes to US assets.
 * Set by the user on 2026-08-28, replacing the previous 21% (5% stocks +
 * 16% ETF). These are the neutral targets — the valuation tilt engine may
 * modulate them; they are deliberately NOT hardcoded at the call sites.
 */
export const US_TARGET = {
  total: 0.25,
  etf: 0.15,
  stock: 0.10,
} as const;

if (Math.abs(US_TARGET.etf + US_TARGET.stock - US_TARGET.total) > 1e-9) {
  throw new Error('US_TARGET sleeves must sum to the total');
}

export type UsAssetKind = 'etf' | 'stock';

// ── The three buckets ─────────────────────────────────────────────────────

export type Bucket = 'part1' | 'part2' | 'part3';

export const BUCKETS: Record<Bucket, { label: string; horizon: string; years: number }> = {
  part1: { label: 'Part 1', horizon: '15 years', years: 15 },
  part2: { label: 'Part 2', horizon: '5-10 years', years: 7.5 },
  part3: { label: 'Part 3', horizon: '2-3 years', years: 2.5 },
};

/**
 * How each US sleeve maps across the buckets.
 *
 * 🔴 PART 3 IS DELIBERATELY ZERO FOR US EQUITY. This is a considered
 * decision, not an oversight — three independent reasons, any one of which
 * would be sufficient:
 *
 *   1. TAX. US LTCG requires a 24-month hold. Part 3's horizon is 2-3 years,
 *      so a meaningful share of it would be sold INSIDE that window at slab
 *      rate (up to 30%+) — the harshest treatment anywhere in this portfolio,
 *      and far worse than India's flat 20% STCG.
 *   2. COST. Exiting a US position costs ~1-2% once the FX round-trip is
 *      counted, against ~0.1-0.15% for an India position — an order of
 *      magnitude more. Short holding periods amplify that drag rather than
 *      amortising it.
 *   3. VOLATILITY. Equity over 2-3 years has a wide dispersion of outcomes.
 *      goals.ts already glides short-horizon money INTO safe assets for
 *      exactly this reason; putting US equity in the shortest bucket would
 *      contradict that.
 *
 * Individual stocks sit entirely in Part 1: they were specified as a
 * long-horizon satellite, and single-name risk is least defensible over
 * short horizons.
 *
 * These are editable weights, not laws — but change them deliberately, and
 * re-read the three reasons above before putting anything in part3.
 */
export const US_BUCKET_SPLIT: Record<UsAssetKind, Record<Bucket, number>> = {
  etf: { part1: 0.70, part2: 0.30, part3: 0 },
  stock: { part1: 1.0, part2: 0, part3: 0 },
};

export type BucketAmounts = Record<Bucket, number>;

/**
 * Splits one row's rupees across buckets, exactly. Rounding residue lands on
 * the largest bucket so the parts always sum to the whole — the same
 * discipline allocateSleeve() uses for sleeve totals.
 */
export function splitAcrossBuckets(amountInr: number, kind: UsAssetKind): BucketAmounts {
  const weights = US_BUCKET_SPLIT[kind];
  const raw: BucketAmounts = {
    part1: amountInr * weights.part1,
    part2: amountInr * weights.part2,
    part3: amountInr * weights.part3,
  };
  const rounded: BucketAmounts = {
    part1: Math.round(raw.part1),
    part2: Math.round(raw.part2),
    part3: Math.round(raw.part3),
  };
  const residue = amountInr - (rounded.part1 + rounded.part2 + rounded.part3);
  if (residue !== 0) {
    const largest = (Object.keys(rounded) as Bucket[]).reduce((a, b) => (rounded[a] >= rounded[b] ? a : b));
    rounded[largest] += residue;
  }
  return rounded;
}

export interface UsHolding {
  symbol: string;
  /**
   * The ledger key for this holding (`US:<investment_code>` — rule 45).
   *
   * 🔴 REQUIRED, and it is this sleeve's IDENTITY — allocation targets, gaps and
   * lookups are all keyed on it. `symbol` is a display label that is not unique
   * (rule 40), and using it as the identity silently merged two ledger rows
   * that shared a name.
   */
  key: string;
  name?: string;
  kind: UsAssetKind;
  /** Current market value, INR. */
  valueInr: number;
}

export interface AllocationRow {
  symbol: string;
  /** Ledger key, passed through from the holding. Unique; `symbol` is not. */
  key: string;
  name?: string;
  kind: UsAssetKind;
  amountInr: number;
  amountUsd: number | null;
  /** Share of the whole monthly contribution this row represents. */
  pctOfMonthly: number;
  /** Weight within its own sleeve, after this contribution. */
  resultingSleeveWeight: number;
  reason: string;
  /** How this row's rupees split across the three buckets. */
  buckets: BucketAmounts;
}

export interface UsContributionPlan {
  monthlyAmountInr: number;
  usTotalInr: number;
  etfSleeveInr: number;
  stockSleeveInr: number;
  /** Left for the India sleeve — this module does not allocate it. */
  remainderInr: number;
  /** US total per bucket, across every row. */
  bucketTotals: BucketAmounts;
  rows: AllocationRow[];
  usdInr: number | null;
  /** Populated when something prevents a complete plan. */
  warnings: string[];
}

function round(n: number): number {
  return Math.round(n);
}

/**
 * Distributes `sleeveAmount` across `holdings` by closing the gap to target
 * weights. When no explicit targets are given, current weights ARE the target,
 * which makes the allocation weight-preserving rather than opinionated.
 */
export function allocateSleeve(
  sleeveAmount: number,
  holdings: UsHolding[],
  targetWeights?: Record<string, number>,
): { key: string; symbol: string; amountInr: number; resultingSleeveWeight: number; reason: string }[] {
  if (sleeveAmount <= 0 || holdings.length === 0) return [];

  const currentTotal = holdings.reduce((s, h) => s + Math.max(0, h.valueInr), 0);
  const postTotal = currentTotal + sleeveAmount;

  // 🔴 IDENTITY IS `key`, NEVER `symbol`. `symbol` is a DISPLAY NAME — INDmoney's
  // US rows carry no ticker (rule 31) — and it is not unique: the ledger has
  // held the same position twice under two key schemes, so "Vanguard S&P 500
  // ETF" named two different rows. Keying the targets, gaps and the final
  // `holdings.find()` on the name made both rows resolve to the SAME holding,
  // so one row of every pair carried another holding's key — and a contribution
  // saved from it would have been recorded against the wrong position. Rule 40
  // says a name is never a unique key; this is that rule in the US sleeve.
  const targets: Record<string, number> = {};
  let targetSum = 0;
  for (const h of holdings) {
    let t: number;
    // Caller-supplied weights are keyed by SYMBOL (the public shape), so they
    // are looked up by name — but they never become the identity.
    if (targetWeights && targetWeights[h.symbol] !== undefined) {
      t = targetWeights[h.symbol];
    } else if (currentTotal > 0) {
      t = Math.max(0, h.valueInr) / currentTotal;
    } else {
      t = 1 / holdings.length;
    }
    targets[h.key] = t;
    targetSum += t;
  }
  if (targetSum > 0) {
    for (const k of Object.keys(targets)) targets[k] /= targetSum;
  }

  // Gap to target, measured against the POST-contribution total.
  const gaps = holdings.map((h) => {
    const targetValue = postTotal * targets[h.key];
    return { key: h.key, gap: Math.max(0, targetValue - Math.max(0, h.valueInr)) };
  });
  const gapSum = gaps.reduce((s, g) => s + g.gap, 0);

  // If every position is already at or above target, fall back to target
  // weights so the money still goes somewhere sensible.
  const basis = gapSum > 0
    ? gaps.map((g) => ({ key: g.key, share: g.gap / gapSum }))
    : holdings.map((h) => ({ key: h.key, share: targets[h.key] }));

  const raw = basis.map((b) => ({ key: b.key, amountInr: sleeveAmount * b.share }));

  // Round to whole rupees, pushing any residue onto the largest row so the
  // sleeve total is exact.
  const rounded = raw.map((r) => ({ ...r, amountInr: round(r.amountInr) }));
  const residue = sleeveAmount - rounded.reduce((s, r) => s + r.amountInr, 0);
  if (rounded.length > 0 && residue !== 0) {
    let idx = 0;
    for (let i = 1; i < rounded.length; i++) if (rounded[i].amountInr > rounded[idx].amountInr) idx = i;
    rounded[idx].amountInr += residue;
  }

  return rounded.map((r) => {
    const h = holdings.find((x) => x.key === r.key)!;
    const resulting = postTotal > 0 ? (Math.max(0, h.valueInr) + r.amountInr) / postTotal : 0;
    const target = targets[r.key];
    const drift = resulting - target;

    let reason: string;
    if (currentTotal === 0) {
      reason = 'Opening position — sleeve is empty, so weight is spread evenly.';
    } else if (gapSum === 0) {
      reason = 'All positions at or above target; allocated at target weight.';
    } else if (Math.max(0, h.valueInr) / currentTotal < target - 0.01) {
      reason = `Below target weight (${(target * 100).toFixed(0)}%) — topped up to close the gap.`;
    } else {
      reason = `Near target weight (${(target * 100).toFixed(0)}%) — small top-up to hold the shape.`;
    }
    return { key: r.key, symbol: h.symbol, amountInr: r.amountInr, resultingSleeveWeight: resulting, reason };
  });
}

/**
 * Builds the full US plan for one month's contribution.
 *
 * `usdInr` is optional: when absent, USD columns are null rather than
 * estimated. A financial statement must never show a guessed conversion —
 * an absent rate is reported as absent.
 */
export function planUsContribution(opts: {
  monthlyAmountInr: number;
  holdings: UsHolding[];
  usdInr?: number | null;
  etfTargets?: Record<string, number>;
  stockTargets?: Record<string, number>;
  targets?: { total: number; etf: number; stock: number };
  /**
   * Explicit sleeve amounts, overriding `monthly × targets`.
   *
   * 🔴 Needed once the month's EXISTING investment is netted off: the caller
   * has already worked out how much new money each sleeve should receive for
   * the MONTH to land on target (`allocateAcrossSleeves`), and re-deriving it
   * from `monthly × t.etf` here would discard that and split the new money at
   * the raw percentages — the exact error that ends a month at 94% India.
   * The target FRACTIONS are untouched either way; only the rupees differ.
   */
  sleeveOverrides?: { etfInr: number; stockInr: number };
}): UsContributionPlan {
  const t = opts.targets ?? US_TARGET;
  const warnings: string[] = [];
  const monthly = Math.max(0, opts.monthlyAmountInr);

  const etfSleeve = opts.sleeveOverrides ? Math.max(0, round(opts.sleeveOverrides.etfInr)) : round(monthly * t.etf);
  const stockSleeve = opts.sleeveOverrides
    ? Math.max(0, round(opts.sleeveOverrides.stockInr))
    : round(monthly * t.total) - round(monthly * t.etf);
  const usTotal = etfSleeve + stockSleeve;

  const etfs = opts.holdings.filter((h) => h.kind === 'etf');
  const stocks = opts.holdings.filter((h) => h.kind === 'stock');

  if (etfs.length === 0) warnings.push('No existing US ETF holdings — the ETF sleeve cannot be allocated to existing positions.');
  if (stocks.length === 0) warnings.push('No existing US stock holdings — the stock sleeve cannot be allocated to existing positions.');

  const usdInr = opts.usdInr ?? null;
  if (usdInr === null) warnings.push('USD/INR rate unavailable — USD amounts are not shown rather than estimated.');

  const build = (
    allocs: ReturnType<typeof allocateSleeve>,
    kind: UsAssetKind,
  ): AllocationRow[] =>
    allocs.map((a) => {
      const h = opts.holdings.find((x) => x.key === a.key)!;
      return {
        symbol: a.symbol,
        key: h.key,
        name: h.name,
        kind,
        amountInr: a.amountInr,
        amountUsd: usdInr && usdInr > 0 ? Number((a.amountInr / usdInr).toFixed(2)) : null,
        pctOfMonthly: monthly > 0 ? a.amountInr / monthly : 0,
        resultingSleeveWeight: a.resultingSleeveWeight,
        reason: a.reason,
        buckets: splitAcrossBuckets(a.amountInr, kind),
      };
    });

  const rows = [
    ...build(allocateSleeve(etfSleeve, etfs, opts.etfTargets), 'etf'),
    ...build(allocateSleeve(stockSleeve, stocks, opts.stockTargets), 'stock'),
  ];

  const bucketTotals: BucketAmounts = rows.reduce<BucketAmounts>(
    (acc, r) => ({
      part1: acc.part1 + r.buckets.part1,
      part2: acc.part2 + r.buckets.part2,
      part3: acc.part3 + r.buckets.part3,
    }),
    { part1: 0, part2: 0, part3: 0 },
  );

  return {
    monthlyAmountInr: monthly,
    usTotalInr: usTotal,
    etfSleeveInr: etfSleeve,
    stockSleeveInr: stockSleeve,
    remainderInr: monthly - usTotal,
    bucketTotals,
    rows,
    usdInr,
    warnings,
  };
}
