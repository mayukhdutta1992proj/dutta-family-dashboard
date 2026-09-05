// src/lib/investments/manualSplit.ts
//
// Manual override of the India sleeve's per-fund split.
//
// The user has active SIPs on some funds, so the engine's suggested amount is
// not always the amount they will actually place. They can set a fund's figure
// by hand; everything they have NOT set absorbs the difference, and the sleeve
// total never moves.
//
// 🔒 This changes only WHERE this month's money is pointed. It writes nothing,
// touches no holding, and places no order (rule 23). The ledger, the exit
// evaluator and the valuation signal are all downstream of holdings, not of
// this split, so none of them can be affected by an override here.

/** One candidate for the sleeve, with the amount the engine suggested. */
export interface SplitRow {
  key: string;
  suggestedInr: number;
}

export interface SplitResultRow {
  key: string;
  amountInr: number;
  /** True when this figure came from the user, not the engine. */
  pinned: boolean;
}

export interface SplitResult {
  rows: SplitResultRow[];
  /** Sum of the user-set figures. */
  pinnedInr: number;
  /** What is left for the funds the user has not set. */
  remainingInr: number;
  /**
   * True when the pinned figures alone meet or exceed the sleeve, so every
   * unpinned fund is left at zero. Surfaced, never silently absorbed.
   */
  saturated: boolean;
}

/**
 * Distributes `totalInr` across `rows`, honouring `pinned` exactly and
 * splitting the remainder across the rest **in proportion to what the engine
 * suggested for them**.
 *
 * Proportional, not equal: the engine's split already encodes segment weights
 * and how far each fund sits below its target, and an override is a statement
 * about ONE fund — not a reason to discard that reasoning for the others.
 *
 * The result always sums to exactly `totalInr` (see the largest-remainder pass
 * below) so the displayed rows can never disagree with the sleeve headline.
 */
export function redistribute(opts: {
  rows: SplitRow[];
  totalInr: number;
  pinned: Record<string, number>;
}): SplitResult {
  const total = Math.max(0, Math.round(opts.totalInr));
  const rows = opts.rows;

  // A pin is clamped to [0, total] individually; the cumulative clamp below
  // handles the case where several pins together exceed the sleeve.
  const clamp = (n: number): number => Math.min(total, Math.max(0, Math.round(n)));

  let pinnedInr = 0;
  const pins = new Map<string, number>();
  for (const r of rows) {
    const raw = opts.pinned[r.key];
    if (raw === undefined || !Number.isFinite(raw)) continue;
    // Cumulative clamp: the sleeve is a hard ceiling, so a pin can only claim
    // what is still unclaimed. Without this, two pins of 40,000 against a
    // 56,000 sleeve would produce rows summing to 80,000.
    const v = Math.min(clamp(raw), total - pinnedInr);
    pins.set(r.key, v);
    pinnedInr += v;
  }

  const remainingInr = total - pinnedInr;
  const unpinned = rows.filter((r) => !pins.has(r.key));
  const saturated = unpinned.length > 0 && remainingInr <= 0;

  // Proportional weights over the unpinned rows. When every unpinned fund was
  // suggested zero there is no proportion to preserve, so fall back to an even
  // split rather than dividing by zero and emitting NaN.
  const weightSum = unpinned.reduce((s, r) => s + Math.max(0, r.suggestedInr), 0);
  const exact = new Map<string, number>();
  for (const r of unpinned) {
    const w = weightSum > 0 ? Math.max(0, r.suggestedInr) / weightSum : 1 / unpinned.length;
    exact.set(r.key, remainingInr > 0 ? remainingInr * w : 0);
  }

  // Largest-remainder apportionment. Rounding each share independently leaves
  // the rows a few rupees off the sleeve, and a split that visibly fails to add
  // up reads as a calculation error even when every figure is individually
  // right.
  const floors = new Map<string, number>();
  let floorSum = 0;
  for (const [k, v] of exact) {
    const f = Math.floor(v);
    floors.set(k, f);
    floorSum += f;
  }
  let leftover = (remainingInr > 0 ? remainingInr : 0) - floorSum;
  const byRemainder = [...exact.entries()].sort((a, b) => b[1] - Math.floor(b[1]) - (a[1] - Math.floor(a[1])));
  for (const [k] of byRemainder) {
    if (leftover <= 0) break;
    floors.set(k, (floors.get(k) ?? 0) + 1);
    leftover -= 1;
  }

  return {
    rows: rows.map((r) => ({
      key: r.key,
      amountInr: pins.has(r.key) ? pins.get(r.key)! : floors.get(r.key) ?? 0,
      pinned: pins.has(r.key),
    })),
    pinnedInr,
    remainingInr: Math.max(0, remainingInr),
    saturated,
  };
}

/**
 * Rescales a row's horizon buckets when its amount is overridden.
 *
 * Part 1 / Part 2 / Part 3 are a SUBDIVISION of the row's rupees, not extra
 * money, so they must continue to sum to the row's amount. The horizon mix
 * itself is a property of the instrument (a 24-month US gate does not move
 * because the user typed a different figure), so the proportions are preserved
 * and only the scale changes.
 *
 * `fromInr === 0` leaves the buckets at zero rather than inventing a mix: the
 * engine allocated nothing to this row, so there is no proportion to scale.
 */
export function rescaleBuckets(
  buckets: Record<string, number>,
  fromInr: number,
  toInr: number,
): Record<string, number> {
  const keys = Object.keys(buckets);
  if (fromInr <= 0 || toInr <= 0) {
    return Object.fromEntries(keys.map((k) => [k, 0]));
  }

  const exact = keys.map((k) => ({ k, v: (buckets[k] / fromInr) * toInr }));
  const out: Record<string, number> = {};
  let floorSum = 0;
  for (const { k, v } of exact) {
    out[k] = Math.floor(v);
    floorSum += out[k];
  }
  // Same largest-remainder pass as redistribute(): the parts must add up to the
  // row exactly, or the table contradicts its own total.
  let leftover = Math.round(toInr) - floorSum;
  const order = [...exact].sort((a, b) => b.v - Math.floor(b.v) - (a.v - Math.floor(a.v)));
  for (const { k } of order) {
    if (leftover <= 0) break;
    out[k] += 1;
    leftover -= 1;
  }
  return out;
}

// ── Sleeve-level allocation, net of what the month already holds ────────────

export interface SleeveGap<S extends string> {
  /** Where the sleeve should END the month, given the month's total. */
  targetInr: number;
  /** Already committed to it this month. */
  alreadyInr: number;
  /** New money directed here. Sums across sleeves to exactly `newAmountInr`. */
  amountInr: number;
  /** True when the sleeve is already at or past its share for the month. */
  saturated: boolean;
  sleeve: S;
}

/**
 * Splits NEW money across sleeves so the MONTH ends on its target percentages.
 *
 * 🔴 THE PERCENTAGES APPLY TO THE MONTH'S TOTAL, NOT TO EACH INSTALMENT. That
 * distinction is the whole point. Invest ₹1,00,000 into India, then add
 * ₹70,000 at a "80% India / 20% US" target: splitting the ₹70,000 at 80/20
 * ends the month at 94% India, nowhere near the target it claimed to follow.
 * Measuring the gap to where each sleeve SHOULD end sends ₹36,000 to India and
 * ₹34,000 to US, landing the month at exactly 80/20.
 *
 * 🔴 THE TARGET FRACTIONS ARE AN INPUT AND ARE NEVER TOUCHED HERE. They come
 * from the valuation tilt, and this function only decides how new money reaches
 * them — it must never modify the split itself (user instruction, 2026-09-06).
 *
 * The gaps sum to `newAmountInr` by construction: `Σ(total×fᵢ − alreadyᵢ)` is
 * `total − already`, and `total = already + new`. They diverge only when a
 * sleeve is ALREADY past its share, whose gap is negative; those clamp to zero
 * and the rest are rescaled, because new money cannot un-invest anything.
 *
 * A largest-remainder pass makes the rupees sum exactly — the same discipline
 * as `redistribute()`, for the same reason: a plan whose parts do not add up to
 * the amount being invested is not a plan.
 */
export function allocateAcrossSleeves<S extends string>(opts: {
  newAmountInr: number;
  /** Sleeve → its share of the month's TOTAL. Should sum to 1. */
  targetFractionBySleeve: Record<S, number>;
  /** Sleeve → what this month already committed to it. */
  alreadyBySleeve: Record<S, number>;
}): SleeveGap<S>[] {
  const sleeves = Object.keys(opts.targetFractionBySleeve) as S[];
  const newAmount = Math.max(0, Math.round(opts.newAmountInr));
  const alreadyOf = (s: S) => Math.max(0, opts.alreadyBySleeve[s] ?? 0);

  const alreadyTotal = sleeves.reduce((sum, s) => sum + alreadyOf(s), 0);
  const monthTotal = alreadyTotal + newAmount;

  const gaps = sleeves.map((s) => {
    const targetInr = monthTotal * (opts.targetFractionBySleeve[s] ?? 0);
    return { sleeve: s, targetInr, alreadyInr: alreadyOf(s), gap: targetInr - alreadyOf(s) };
  });

  const positive = gaps.map((g) => Math.max(0, g.gap));
  const positiveSum = positive.reduce((a, b) => a + b, 0);

  // Every sleeve already at or past its share, or nothing new to place: there
  // is no gap to close, so fall back to the raw target split of the new money.
  // Never leave it unallocated — the user is investing it either way.
  const raw =
    positiveSum > 0
      ? positive.map((p) => (p / positiveSum) * newAmount)
      : sleeves.map((s) => (opts.targetFractionBySleeve[s] ?? 0) * newAmount);

  const rounded = raw.map((v) => Math.round(v));
  let residue = newAmount - rounded.reduce((a, b) => a + b, 0);
  // Largest-remainder: hand the rounding residue to the biggest rows first.
  const order = raw
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac);
  for (let k = 0; residue !== 0 && k < order.length * 2; k++) {
    const i = order[k % order.length].i;
    const step = residue > 0 ? 1 : -1;
    if (rounded[i] + step < 0) continue;
    rounded[i] += step;
    residue -= step;
  }

  return gaps.map((g, i) => ({
    sleeve: g.sleeve,
    targetInr: g.targetInr,
    alreadyInr: g.alreadyInr,
    amountInr: rounded[i],
    saturated: g.gap <= 0,
  }));
}
