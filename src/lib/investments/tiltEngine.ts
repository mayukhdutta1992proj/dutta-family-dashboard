// src/lib/investments/tiltEngine.ts
// ─────────────────────────────────────────────────────────────────────────────
// The valuation signal: is India or the US unusually expensive RIGHT NOW,
// relative to how this pair normally trades?
//
// PURE — no I/O. Every input is passed in, so this is directly unit-testable
// and can't silently depend on live state. Same discipline as goals.ts.
//
// ── Why the RELATIVE gap, not raw levels ─────────────────────────────────
// India trading cheaper than the US is STRUCTURALLY NORMAL, not a signal:
// sector mix (S&P ~35% tech vs Nifty ~35% financials) and higher Indian
// rates both justify a permanent discount. Comparing raw P/Es would flash
// "India is cheap!" permanently and be useless.
//
// So the signal is the RATIO, scored against its own long-run reference:
//     gap       = S&P P/E now      / Nifty P/E now
//     reference = S&P P/E 10yr avg / Nifty P/E 10yr avg
//     deviation = gap / reference - 1
// Only "is this pair unusually wide or narrow for itself" is asked.
//
// ── Why CAPE is a footnote, not the headline ─────────────────────────────
// Shiller CAPE is 10yr cyclically-adjusted; NSE publishes simple trailing
// P/E. They are DIFFERENT METRICS and never truly comparable. CAPE is
// retained as a long-horizon context indicator (it carries the actual
// predictive research) but must never drive the headline gap.
//
// 🔒 Decision support, not advice. Outputs RANGES, never point estimates.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Published long-run averages, refreshed roughly annually. These replace
 * ~300 historical NSE fetches that an earlier design required to build a
 * percentile — a 25-year sample was always going to be weak evidence, and
 * comparing two long-run means captures the same signal for ~1% of the work.
 */
export const NIFTY50_PE_10Y_AVG = 23.37;
export const SP500_PE_10Y_AVG = 25.27;

/** Deviation outside ±10% is "unusual"; inside it is noise. */
export const GAP_NEUTRAL_BAND = 0.10;

export type TiltBand = 'strong_india' | 'mild_india' | 'neutral' | 'us';

export interface RelativeGap {
  gap: number;
  reference: number;
  /** gap/reference - 1. Positive = US unusually expensive vs India. */
  deviation: number;
  band: TiltBand;
  /** How far each leg sits from its OWN 10yr average — shows which side moved. */
  spVsOwnAvg: number;
  niftyVsOwnAvg: number;
}

export function relativeGap(
  sp500PeNow: number,
  nifty50PeNow: number,
  sp500Avg: number = SP500_PE_10Y_AVG,
  niftyAvg: number = NIFTY50_PE_10Y_AVG,
): RelativeGap {
  if (sp500PeNow <= 0 || nifty50PeNow <= 0 || sp500Avg <= 0 || niftyAvg <= 0) {
    throw new Error('P/E inputs must be positive');
  }
  const gap = sp500PeNow / nifty50PeNow;
  const reference = sp500Avg / niftyAvg;
  const deviation = gap / reference - 1;

  let band: TiltBand;
  if (deviation > GAP_NEUTRAL_BAND * 2) band = 'strong_india';
  else if (deviation > GAP_NEUTRAL_BAND) band = 'mild_india';
  else if (deviation < -GAP_NEUTRAL_BAND) band = 'us';
  else band = 'neutral';

  return {
    gap,
    reference,
    deviation,
    band,
    spVsOwnAvg: sp500PeNow / sp500Avg - 1,
    niftyVsOwnAvg: nifty50PeNow / niftyAvg - 1,
  };
}

// ── Currency: the correction that changes every US number ─────────────────

/**
 * REER level at which the rupee is considered fairly valued. Below this the
 * rupee is cheap in real terms, which REDUCES expected future depreciation.
 */
export const REER_FAIR = 100;
/** Years over which a REER gap is assumed to close. */
export const REER_REVERSION_YEARS = 10;

export interface DepreciationBand {
  low: number;
  base: number;
  high: number;
}

/**
 * Expected INR depreciation, DERIVED from live REER — never a fixed historical
 * constant. This matters more than it looks: a US asset held by an Indian
 * investor earns `return_in_USD + INR_depreciation`, and an earlier version of
 * this analysis omitted the second term entirely, systematically overstating
 * India's relative attractiveness.
 *
 * Using the trailing ~3.5% historical average would OVERSTATE the US tailwind
 * by ~2%/yr today, because the rupee is already cheap in real terms and the
 * inflation gap has narrowed. At a flat 3.5% the India tilt would invert
 * beyond ~7 years; at the REER-derived rate it survives at every horizon but
 * is much weaker than the raw gap implies.
 */
export function expectedDepreciation(
  reer: number,
  indiaInflation: number,
  usInflation: number,
  reversionWeight = 0.5,
): DepreciationBand {
  const inflationGap = indiaInflation - usInflation;
  const reversion = ((reer - REER_FAIR) / REER_FAIR) / REER_REVERSION_YEARS;
  const base = inflationGap + reversion * reversionWeight;
  // Half a point either side — this is an estimate band, not a point forecast.
  return { low: base - 0.005, base, high: base + 0.005 };
}

// ── Horizon-graded confidence ─────────────────────────────────────────────

export type Horizon = '1yr' | '3yr' | '5yr' | '10yr';
export type Confidence = 'none' | 'low' | 'moderate' | 'high';

/**
 * CAPE's measured R² against forward returns is 0.43-0.78 at TEN years,
 * ~0.25 at five, and ~0.02 at two-to-three. The source literature is explicit
 * that shorter horizons are weaker, so confidence is graded accordingly and
 * 1yr returns NO directional output at all.
 *
 * Do not "fix" the 5yr rating upward to match a 5-year goal. The gap between
 * a 5-year question and a 10-year-validated signal is real, and disclosing it
 * is the point.
 */
export const HORIZON_CONFIDENCE: Record<Horizon, Confidence> = {
  '1yr': 'none',
  '3yr': 'low',
  '5yr': 'moderate',
  '10yr': 'high',
};

// ── Segment scoring ───────────────────────────────────────────────────────

export interface SegmentRead {
  name: string;
  pe: number;
  /** Cheap / normal / rich relative to the Nifty 50 baseline. */
  standing: 'cheaper' | 'in_line' | 'richer';
  /** Ratio to Nifty 50's P/E — 1.0 means identical. */
  vsLargeCap: number;
}

/**
 * Scores each Indian segment against LARGE CAP, not against "India" as a
 * single thing. Mid and small caps routinely trade at very different
 * multiples, and a portfolio heavy in them is not "India-weighted" — it is
 * making a much richer bet than the headline Nifty number suggests.
 */
export function scoreSegments(segments: Record<string, { pe: number }>): SegmentRead[] {
  const large = segments['NIFTY 50']?.pe;
  if (!large || large <= 0) return [];

  return Object.entries(segments).map(([name, v]) => {
    const ratio = v.pe / large;
    let standing: SegmentRead['standing'];
    if (ratio > 1.15) standing = 'richer';
    else if (ratio < 0.9) standing = 'cheaper';
    else standing = 'in_line';
    return { name, pe: v.pe, standing, vsLargeCap: ratio };
  });
}

// ── The assembled outlook ─────────────────────────────────────────────────

export interface OutlookInputs {
  sp500Pe: number | null;
  nifty50Pe: number | null;
  sp500Cape: number | null;
  us10y: number | null;
  india10y: number | null;
  inrReer: number | null;
  segments: Record<string, { pe: number }> | null;
  indiaInflation?: number;
  usInflation?: number;
}

export interface Outlook {
  gap: RelativeGap | null;
  segments: SegmentRead[];
  depreciation: DepreciationBand | null;
  cape: number | null;
  /** Earnings yield minus local 10Y. Structurally negative in India — only
   *  meaningful against its OWN history, never compared across markets. */
  usErp: number | null;
  indiaErp: number | null;
  confidence: Record<Horizon, Confidence>;
  /** Plain-language read of the headline signal. */
  summary: string;
  /** Anything that couldn't be computed, and why — never silently omitted. */
  unavailable: string[];
}

export function buildOutlook(inputs: OutlookInputs): Outlook {
  const unavailable: string[] = [];

  let gap: RelativeGap | null = null;
  if (inputs.sp500Pe && inputs.nifty50Pe) {
    gap = relativeGap(inputs.sp500Pe, inputs.nifty50Pe);
  } else {
    unavailable.push('Relative valuation gap (needs both S&P and Nifty P/E)');
  }

  const segments = inputs.segments ? scoreSegments(inputs.segments) : [];
  if (!inputs.segments) unavailable.push('Segment breakdown (needs NSE index data)');

  let depreciation: DepreciationBand | null = null;
  if (inputs.inrReer) {
    depreciation = expectedDepreciation(
      inputs.inrReer,
      inputs.indiaInflation ?? 0.045,
      inputs.usInflation ?? 0.025,
    );
  } else {
    unavailable.push('Expected INR depreciation (needs REER)');
  }

  const usErp = inputs.sp500Pe && inputs.us10y !== null ? 100 / inputs.sp500Pe - inputs.us10y : null;
  if (usErp === null) unavailable.push('US equity risk premium (needs S&P P/E and US 10Y)');

  const indiaErp =
    inputs.nifty50Pe && inputs.india10y !== null ? 100 / inputs.nifty50Pe - inputs.india10y : null;
  if (indiaErp === null) unavailable.push('India equity risk premium (needs Nifty P/E and India 10Y)');

  return {
    gap,
    segments,
    depreciation,
    cape: inputs.sp500Cape,
    usErp,
    indiaErp,
    confidence: HORIZON_CONFIDENCE,
    summary: describeGap(gap),
    unavailable,
  };
}

export function describeGap(gap: RelativeGap | null): string {
  if (!gap) return 'The valuation signal is unavailable — key inputs could not be fetched.';
  const pct = (gap.deviation * 100).toFixed(1);
  const sp = (gap.spVsOwnAvg * 100).toFixed(1);
  const nifty = (gap.niftyVsOwnAvg * 100).toFixed(1);
  const legs = `The S&P sits ${sp}% from its own 10-year average and the Nifty ${nifty}% from its own.`;

  switch (gap.band) {
    case 'strong_india':
      return `The US is ${pct}% more expensive than usual relative to India — a wide gap by this pair's own standards. ${legs}`;
    case 'mild_india':
      return `The US is modestly more expensive than usual relative to India (${pct}%). ${legs}`;
    case 'us':
      return `The usual India discount has narrowed or closed (${pct}%), which historically favours the US leg. ${legs}`;
    default:
      return `The two markets are priced about as they normally are relative to each other (${pct}%). ${legs}`;
  }
}

// ── Modulating the US target from the valuation signal ────────────────────

export interface ModulatedTarget {
  band: TiltBand;
  /** Share of the monthly contribution for US, as a RANGE. */
  low: number;
  base: number;
  high: number;
  /** The unmodulated starting point, for comparison. */
  neutralTarget: number;
  reason: string;
  /** Populated when valuation and diversification disagree. Shown, never
   *  silently resolved — both readings are defensible. */
  tension: string | null;
}

/**
 * Hard limits on how far the signal may move the US share.
 *
 * These exist because the research is explicit that fine-grained tactical
 * tuning clusters into overfitting. A valuation signal validated at 10-year
 * horizons should nudge a destination allocation, not whipsaw it — so the
 * band can shift the target by roughly a fifth either way and no further.
 *
 * The floor also encodes a separate argument: below ~15% the US sleeve stops
 * being meaningful diversification at all, whatever valuation says.
 */
export const US_TARGET_FLOOR = 0.15;
export const US_TARGET_CEILING = 0.35;

/** Relative shift applied to the neutral target, per band. */
const BAND_SHIFT: Record<TiltBand, number> = {
  strong_india: -0.20,
  mild_india: -0.10,
  neutral: 0,
  us: +0.25,
};

const BAND_REASON: Record<TiltBand, string> = {
  strong_india:
    'The US is unusually expensive relative to India by this pair\u2019s own standards, so new money leans further toward India this month.',
  mild_india: 'The US is modestly expensive relative to India, so the US share is trimmed slightly.',
  neutral: 'The two markets are priced about as they normally are relative to each other — no tilt applied.',
  us: 'India\u2019s usual discount has narrowed or closed, which historically favours a larger US share.',
};

/**
 * Turns a tilt band into a US contribution target range.
 *
 * `currentUsWeight` (the US sleeve's share of the EXISTING portfolio, 0-1) is
 * optional and does not change the numbers — it only decides whether a
 * tension note is raised. That separation is deliberate: the valuation signal
 * should not quietly absorb a diversification argument, because the two can
 * legitimately point opposite ways and the user needs to see that.
 */
export function modulateUsTarget(
  band: TiltBand,
  neutralTarget = 0.25,
  currentUsWeight?: number | null,
): ModulatedTarget {
  const shifted = neutralTarget * (1 + BAND_SHIFT[band]);
  const base = Math.min(US_TARGET_CEILING, Math.max(US_TARGET_FLOOR, shifted));

  // Always a range — a point estimate implies a precision this signal
  // does not have.
  const low = Math.max(US_TARGET_FLOOR, base - 0.02);
  const high = Math.min(US_TARGET_CEILING, base + 0.02);

  let tension: string | null = null;
  const leansIndia = band === 'strong_india' || band === 'mild_india';
  if (leansIndia && currentUsWeight !== null && currentUsWeight !== undefined && currentUsWeight < 0.05) {
    tension =
      `Valuation says lean away from the US, but the US sleeve is only ` +
      `${(currentUsWeight * 100).toFixed(1)}% of the portfolio — that is a concentration risk, not a ` +
      `diversified position. Building toward the target is a diversification decision; the pace of ` +
      `building is what valuation should influence.`;
  }
  if (band === 'us' && currentUsWeight !== null && currentUsWeight !== undefined && currentUsWeight > 0.4) {
    tension =
      `Valuation favours the US, but the sleeve is already ${(currentUsWeight * 100).toFixed(1)}% of the ` +
      `portfolio — adding further concentrates rather than diversifies.`;
  }

  return { band, low, base, high, neutralTarget, reason: BAND_REASON[band], tension };
}

/**
 * Splits a modulated US total back into ETF and stock sleeves, preserving
 * the 60/40 ratio implied by the neutral 15%/10% split. Keeping the ratio
 * fixed means the valuation signal changes HOW MUCH goes to the US, never
 * the internal shape of the US book — those are different decisions.
 */
export function splitUsTarget(usTotal: number): { total: number; etf: number; stock: number } {
  const etf = usTotal * 0.6;
  return { total: usTotal, etf, stock: usTotal - etf };
}
