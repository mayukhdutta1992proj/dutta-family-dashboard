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
