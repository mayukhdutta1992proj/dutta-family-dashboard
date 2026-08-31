// src/lib/investments/indiaAllocation.ts
// ─────────────────────────────────────────────────────────────────────────────
// Distributes the India sleeve (~75% of every contribution) across the funds
// the user ALREADY holds.
//
// PURE — no I/O. Same discipline as goals.ts and usAllocation.ts.
//
// ── The user's constraints, verbatim ─────────────────────────────────────
//   "distribute the amount available for my existing non-ELSS mutual funds
//    and no new funds"
//   "don't change name — give as is from Groww and CAMS"
//   "you can always add one fund suggestion every month from Groww if you
//    feel it's not there in my list as your suggestion"
//
// So: allocate ONLY to funds already in the ledger, print their names exactly
// as recorded, and surface at most ONE gap as a suggestion — never an
// automatic addition.
//
// ── Why ELSS is excluded from NEW money ──────────────────────────────────
// The ELSS SIP is stopped. Critically, that does NOT mean the units were sold
// — the existing ELSS corpus keeps compounding and still counts in the
// portfolio. It simply receives no new contributions. Excluding it here is
// about where the next rupee goes, not about pretending it isn't held.
//
// ── Why segment valuation drives the weights ─────────────────────────────
// "India" is not one thing. Mid and small caps routinely trade at very
// different multiples from large caps — as of Aug 2026, Midcap 150 at 1.47x
// and Smallcap 250 at 1.67x the Nifty 50 P/E. A portfolio heavy in them is
// making a much richer bet than the headline Nifty number suggests, so new
// money leans toward whichever segment is cheapest against its own norm.
//
// 🔒 Suggestion only. Orders are placed by hand in Groww. See rule 23.
// ─────────────────────────────────────────────────────────────────────────────

export type IndiaSegment =
  | 'large_cap'
  | 'flexi_cap'
  | 'mid_cap'
  | 'small_cap'
  | 'hybrid'
  | 'sectoral'
  | 'gold'
  | 'elss'
  | 'debt'
  | 'unknown';

export const SEGMENT_LABEL: Record<IndiaSegment, string> = {
  large_cap: 'Large cap / Index',
  flexi_cap: 'Flexi / Multi cap',
  mid_cap: 'Mid cap',
  small_cap: 'Small cap',
  hybrid: 'Hybrid',
  sectoral: 'Sectoral / Thematic',
  gold: 'Gold',
  elss: 'ELSS (locked-in class)',
  debt: 'Debt / Liquid',
  unknown: 'Unclassified',
};

/**
 * Classifies a scheme from its name. ORDER MATTERS — the first match wins,
 * and the specific patterns must precede the general ones.
 *
 * ELSS is checked FIRST: "HDFC ELSS Tax Saver" also contains no other
 * segment word, but funds like "Axis Long Term Equity" are ELSS by another
 * name, and misfiling one as flexi-cap would send it new money the user has
 * deliberately stopped.
 *
 * This classification is INTERNAL ONLY. The displayed name is always the
 * recorded one, untouched — the user asked for names exactly as they appear
 * in Groww and CAMS.
 */
export function classifyScheme(schemeName: string): IndiaSegment {
  const n = schemeName.toLowerCase();

  // Normalise hyphens and ampersands to spaces FIRST. Real names use them
  // freely ("HDFC Mid-Cap Opportunities", "Equity & Debt"), and requiring a
  // literal space silently dropped this portfolio's largest mid-cap holding.
  const t = n.replace(/[-&/]/g, ' ').replace(/\s+/g, ' ');

  if (/\belss\b|tax\s*saver|tax\s*saving|long\s*term\s*equity/.test(t)) return 'elss';
  if (/\bgold\b|silver|precious/.test(t)) return 'gold';

  // HYBRID BEFORE DEBT — deliberately. "ICICI Prudential Equity & Debt" is a
  // hybrid fund whose name contains "Debt"; checking debt first classified it
  // as pure debt and cut it out of equity contributions entirely.
  if (/hybrid|balanced|asset\s*alloc|equity\s+and\s+debt|equity\s+debt|children|retirement|savings\s*fund/.test(t)) return 'hybrid';
  if (/\bdebt\b|liquid|money\s*market|overnight|gilt|corporate\s*bond|banking\s+and\s+psu|short\s*duration|ultra\s*short/.test(t)) return 'debt';

  if (/pharma|health|\btech\b|technology|digital|banking|financial|infra|energy|consum|auto|manufactur|defence|\bpsu\b|thematic|sector/.test(t)) return 'sectoral';

  // Specific cap segments before general ones. "Large & Mid" counts as mid:
  // the richer half drives its behaviour, and treating it as large cap would
  // mask the large-cap gap this portfolio actually has.
  if (/small\s*cap/.test(t)) return 'small_cap';
  if (/large\s+and\s+mid|large\s+mid/.test(t)) return 'mid_cap';
  if (/mid\s*cap/.test(t)) return 'mid_cap';
  if (/flexi\s*cap|multi\s*cap|focused|value|contra|dividend\s*yield/.test(t)) return 'flexi_cap';
  if (/large\s*cap|blue\s*chip|top\s*100|nifty|sensex|index|equity\s*50/.test(t)) return 'large_cap';

  return 'unknown';
}

/** Segments that may receive NEW contributions. */
export const ELIGIBLE_SEGMENTS: IndiaSegment[] = [
  'large_cap',
  'flexi_cap',
  'mid_cap',
  'small_cap',
  'hybrid',
];

/**
 * Neutral target weights within the India sleeve.
 *
 * Large cap carries the most because it is the core, it is currently the
 * cheapest Indian segment against its own history, and this portfolio is
 * markedly under-represented there. Sectoral and gold get ZERO new money:
 * sectoral is a satellite that is already held, and gold is ~11% of the
 * portfolio with most of it (the SGB) economically locked until 2028 — its
 * sizing is a separate decision, not part of the equity sleeve.
 */
export const INDIA_NEUTRAL_WEIGHTS: Record<string, number> = {
  large_cap: 0.40,
  flexi_cap: 0.25,
  mid_cap: 0.15,
  small_cap: 0.10,
  hybrid: 0.10,
};

/**
 * Valuation multiplier per segment, from live NSE reads. A segment trading
 * rich against large cap gets less new money; cheaper gets more.
 *
 * Bounded 0.7-1.3 deliberately — the same anti-overfitting reasoning as the
 * US tilt. A valuation signal should nudge weights, not swing them.
 */
export function segmentValuationMultiplier(standing: 'cheaper' | 'in_line' | 'richer' | undefined): number {
  switch (standing) {
    case 'richer':
      return 0.7;
    case 'cheaper':
      return 1.3;
    default:
      return 1.0;
  }
}

export interface IndiaHolding {
  /** Exactly as recorded from Groww/CAMS — never relabelled. */
  schemeName: string;
  /**
   * The registrar's (AMFI) name for the same ISIN, when it differs
   * materially. Shown in brackets beside the Groww name so a rename is
   * visible rather than confusing: e.g. Groww still lists "ICICI Prudential
   * Equity & Debt Fund" while AMFI now calls it "Aggressive Hybrid Fund" —
   * same ISIN, same holding. Null when the names agree.
   */
  altName?: string | null;
  isin: string;
  folioNo: string | null;
  /** Current value, INR. Used for cash-flow rebalancing within a segment. */
  valueInr: number;
}

/**
 * True only when two scheme names differ MATERIALLY. Case, punctuation and
 * the boilerplate words every fund name carries ("Fund", "Plan", "Option",
 * "Growth", "Direct") are ignored — bracketing "HDFC Flexi Cap Direct Plan
 * Growth" against "HDFC Flexi Cap Fund Direct Plan Growth Option" would be
 * pure noise. A genuine rename still shows.
 */
export function namesDifferMaterially(a: string, b: string): boolean {
  const NOISE = new Set(['fund', 'plan', 'option', 'growth', 'direct', 'regular', 'the', 'of', 'and']);
  const norm = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w && !NOISE.has(w)).sort().join(' ');
  return norm(a) !== norm(b);
}

export interface IndiaAllocationRow {
  schemeName: string;
  /** Registrar name when it differs materially — rendered in brackets. */
  altName?: string | null;
  isin: string;
  folioNo: string | null;
  segment: IndiaSegment;
  segmentLabel: string;
  amountInr: number;
  pctOfSleeve: number;
  reason: string;
}

export interface SegmentGap {
  segment: IndiaSegment;
  segmentLabel: string;
  /** Weight that had nowhere to go and was redistributed. */
  orphanedWeight: number;
  note: string;
}

export interface IndiaContributionPlan {
  sleeveInr: number;
  rows: IndiaAllocationRow[];
  /** Held, but deliberately receiving no new money. */
  excluded: { schemeName: string; isin: string | null; segment: IndiaSegment; segmentLabel: string; why: string }[];
  gaps: SegmentGap[];
  warnings: string[];
}

function round(n: number): number {
  return Math.round(n);
}

/**
 * Builds the India plan.
 *
 * Weights are: neutral segment weight × valuation multiplier, renormalised
 * over the segments that actually HAVE a fund. A target segment with no
 * vehicle has its weight redistributed and is reported as a gap — the user
 * decides whether to add a fund, the app never adds one silently.
 */
export function planIndiaContribution(opts: {
  sleeveInr: number;
  holdings: IndiaHolding[];
  /** Segment standing from the tilt engine, keyed by NSE index name. */
  segmentStanding?: Record<string, 'cheaper' | 'in_line' | 'richer'>;
}): IndiaContributionPlan {
  const sleeve = Math.max(0, round(opts.sleeveInr));
  const warnings: string[] = [];
  const excluded: IndiaContributionPlan['excluded'] = [];

  // Map NSE index reads onto our segments.
  const standing = opts.segmentStanding ?? {};
  const multiplierFor = (seg: IndiaSegment): number => {
    switch (seg) {
      case 'large_cap':
        return segmentValuationMultiplier(standing['NIFTY 50']);
      case 'mid_cap':
        return segmentValuationMultiplier(standing['NIFTY MIDCAP 150']);
      case 'small_cap':
        return segmentValuationMultiplier(standing['NIFTY SMALLCAP 250']);
      case 'flexi_cap':
        return segmentValuationMultiplier(standing['NIFTY 500']);
      default:
        return 1.0;
    }
  };

  // Bucket eligible holdings by segment; record the rest as excluded.
  const bySegment = new Map<IndiaSegment, IndiaHolding[]>();
  for (const h of opts.holdings) {
    const seg = classifyScheme(h.schemeName);
    if (!ELIGIBLE_SEGMENTS.includes(seg)) {
      excluded.push({
        schemeName: h.schemeName,
        isin: h.isin ?? null,
        segment: seg,
        segmentLabel: SEGMENT_LABEL[seg],
        why:
          seg === 'elss'
            ? 'ELSS SIP is stopped — existing units keep compounding, but no new money is added'
            : seg === 'gold'
              ? 'Gold is sized separately; most of the sleeve is locked until 2028'
              : seg === 'sectoral'
                ? 'Sectoral holding kept, but not topped up — it is a satellite, not core'
                : seg === 'unknown'
                  ? 'Could not classify this scheme from its name — excluded rather than guessed'
                  : 'Not an equity segment that receives new contributions',
      });
      if (seg === 'unknown') {
        warnings.push(`"${h.schemeName}" could not be classified — it received no allocation.`);
      }
      continue;
    }
    const list = bySegment.get(seg) ?? [];
    list.push(h);
    bySegment.set(seg, list);
  }

  // Effective weight per segment, only for segments with a fund present.
  const gaps: SegmentGap[] = [];
  const effective = new Map<IndiaSegment, number>();
  let weightSum = 0;

  for (const [seg, neutral] of Object.entries(INDIA_NEUTRAL_WEIGHTS) as [IndiaSegment, number][]) {
    const funds = bySegment.get(seg);
    const w = neutral * multiplierFor(seg);
    if (!funds || funds.length === 0) {
      gaps.push({
        segment: seg,
        segmentLabel: SEGMENT_LABEL[seg],
        orphanedWeight: neutral,
        note:
          seg === 'large_cap'
            ? 'No large-cap or index fund is held, so the largest target weight has no vehicle. This is the single fund worth considering adding — it is also currently the cheapest Indian segment.'
            : `No ${SEGMENT_LABEL[seg].toLowerCase()} fund is held, so this weight was redistributed across the funds you do hold.`,
      });
      continue;
    }
    effective.set(seg, w);
    weightSum += w;
  }

  if (weightSum === 0 || sleeve === 0) {
    if (opts.holdings.length > 0 && weightSum === 0) {
      warnings.push('No eligible fund found for new contributions — nothing could be allocated.');
    }
    return { sleeveInr: sleeve, rows: [], excluded, gaps, warnings };
  }

  // Allocate each segment's share across its funds by cash-flow rebalancing:
  // the fund furthest below its equal share within the segment gets the most.
  const rows: IndiaAllocationRow[] = [];
  for (const [seg, w] of effective) {
    const segAmount = sleeve * (w / weightSum);
    const funds = bySegment.get(seg)!;
    const segTotal = funds.reduce((s, f) => s + Math.max(0, f.valueInr), 0);
    const postTotal = segTotal + segAmount;
    const equalShare = 1 / funds.length;

    const gapsToTarget = funds.map((f) => ({
      fund: f,
      gap: Math.max(0, postTotal * equalShare - Math.max(0, f.valueInr)),
    }));
    const gapSum = gapsToTarget.reduce((s, g) => s + g.gap, 0);

    for (const { fund, gap } of gapsToTarget) {
      const share = gapSum > 0 ? gap / gapSum : equalShare;
      const amount = segAmount * share;

      // 🔴 A FUND THAT GETS NOTHING MUST STILL BE REPORTED. This was a bare
      // `continue`, so any holding already at or above its equal share within
      // its segment simply vanished from the page — no row, no exclusion, no
      // reason. SIX of fifteen Indian funds disappeared this way, including
      // HDFC Mid Cap, the LARGEST holding in its segment: it is topped up last
      // precisely BECAUSE it is biggest, which is the allocation working, but
      // the page read as though the fund were not held at all.
      //
      // The arithmetic is unchanged — this only names the outcome. Reporting
      // what received nothing, and why, is the same duty as reporting what
      // succeeded (rule 42); silence is not an explanation.
      if (amount < 1) {
        excluded.push({
          schemeName: fund.schemeName,
          isin: fund.isin ?? null,
          segment: seg,
          segmentLabel: SEGMENT_LABEL[seg],
          why: `Already at or above its share of ${SEGMENT_LABEL[seg].toLowerCase()} — this month's money goes to the funds in that segment sitting below their weight`,
        });
        continue;
      }

      const below = segTotal > 0 && Math.max(0, fund.valueInr) / segTotal < equalShare - 0.01;
      rows.push({
        schemeName: fund.schemeName,
        altName:
          fund.altName && namesDifferMaterially(fund.schemeName, fund.altName) ? fund.altName : null,
        isin: fund.isin,
        folioNo: fund.folioNo,
        segment: seg,
        segmentLabel: SEGMENT_LABEL[seg],
        amountInr: round(amount),
        pctOfSleeve: amount / sleeve,
        reason: below
          ? `Smallest holding in ${SEGMENT_LABEL[seg].toLowerCase()} — topped up first.`
          : `Maintains your ${SEGMENT_LABEL[seg].toLowerCase()} weighting.`,
      });
    }
  }

  // Push rounding residue onto the largest row so the rows sum to the sleeve.
  const allocated = rows.reduce((s, r) => s + r.amountInr, 0);
  const residue = sleeve - allocated;
  if (rows.length > 0 && residue !== 0) {
    let idx = 0;
    for (let i = 1; i < rows.length; i++) if (rows[i].amountInr > rows[idx].amountInr) idx = i;
    rows[idx].amountInr += residue;
    rows[idx].pctOfSleeve = rows[idx].amountInr / sleeve;
  }

  rows.sort((a, b) => b.amountInr - a.amountInr);

  // Every holding passed in must leave here either funded or explained. This
  // is the check that would have caught six funds going missing, so it stays
  // even though the known cause is fixed — a silent drop is invisible by
  // definition, and only an explicit count makes it show up.
  const accounted = rows.length + excluded.length;
  if (accounted !== opts.holdings.length) {
    warnings.push(
      `${opts.holdings.length - accounted} of your ${opts.holdings.length} holdings were neither allocated nor explained — this is a bug in the split, not a statement about those funds.`,
    );
  }

  return { sleeveInr: sleeve, rows, excluded, gaps, warnings };
}
