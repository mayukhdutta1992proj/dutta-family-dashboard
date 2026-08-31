// src/lib/investments/provenance.ts
// ─────────────────────────────────────────────────────────────────────────────
// Typed provenance for every number this feature displays.
//
// PURE — no I/O. Directly unit-testable, same discipline as goals.ts.
//
// ── Why this exists ──────────────────────────────────────────────────────
// The user's standing rule: "as its financial statement never guess any
// current valuation. Being a fund manager app just portray what you have and
// forecast the future."
//
// That is a rule about EPISTEMICS, not formatting. A number is one of three
// things and they must never be blended into a single figure:
//
//   ACTUAL    — observed. A statement line, a live NAV, a recorded payment.
//   DERIVED   — computed from ACTUALs. Must name its inputs.
//   FORECAST  — a projection. Must name its assumptions.
//
// The type system enforces the second and third: a DERIVED value with no
// inputs, or a FORECAST with no assumptions, throws at construction. You
// cannot accidentally present a guess as an observation.
//
// ── The bug this was built to prevent ────────────────────────────────────
// A portfolio total once listed "Non-ELSS MF ₹15,24,559" and "Hybrid
// ₹2,08,571" as separate lines when the hybrid fund was ALREADY INSIDE the
// MF total. The portfolio read ₹36,41,684 when the truth was ₹34,33,113 —
// overstated by 6.1%. sumActuals() rejects duplicate labels for exactly this
// reason: double-counting is silent, plausible, and wrong.
// ─────────────────────────────────────────────────────────────────────────────

export type ValueKind = 'actual' | 'derived' | 'forecast';

export interface ProvenancedValue {
  label: string;
  amount: number;
  kind: ValueKind;
  /** Where an ACTUAL was observed, or which engine produced it. */
  source: string;
  /** The data's own as-of date. ACTUALs should always carry one. */
  asOf: string | null;
  /** DERIVED only: which values this was computed from. Required. */
  inputs?: string[];
  /** FORECAST only: what had to be assumed. Required. */
  assumptions?: string[];
}

export class ProvenanceError extends Error {}

/**
 * Constructs a provenanced value, refusing anything that can't justify
 * itself. Throwing at construction is deliberate: a DERIVED number whose
 * inputs nobody recorded is indistinguishable from a guess later on, and by
 * then it's already on screen.
 */
export function value(v: ProvenancedValue): ProvenancedValue {
  if (!v.label.trim()) {
    throw new ProvenanceError('every value needs a label — an unlabelled figure cannot be audited');
  }
  if (!Number.isFinite(v.amount)) {
    throw new ProvenanceError(`${v.label}: amount must be a finite number, got ${v.amount}`);
  }
  if (v.kind === 'derived' && (!v.inputs || v.inputs.length === 0)) {
    throw new ProvenanceError(`${v.label}: a DERIVED value must list the inputs it was computed from`);
  }
  if (v.kind === 'forecast' && (!v.assumptions || v.assumptions.length === 0)) {
    throw new ProvenanceError(`${v.label}: a FORECAST must list its assumptions`);
  }
  return v;
}

export const actual = (label: string, amount: number, source: string, asOf: string | null = null) =>
  value({ label, amount, kind: 'actual', source, asOf });

export const derived = (label: string, amount: number, inputs: string[], source = 'computed') =>
  value({ label, amount, kind: 'derived', source, asOf: null, inputs });

export const forecast = (label: string, amount: number, assumptions: string[], source = 'projection') =>
  value({ label, amount, kind: 'forecast', source, asOf: null, assumptions });

/**
 * Sums ACTUALs only, rejecting duplicate labels.
 *
 * Two guards, both learned the hard way:
 *   1. Duplicate labels throw. A line item counted twice is the exact bug
 *      that overstated the portfolio by 6.1% (see the header note).
 *   2. Non-ACTUAL values are refused. A total that quietly mixes a forecast
 *      into observed holdings is the "guessed valuation" the user ruled out.
 */
export function sumActuals(label: string, values: ProvenancedValue[], source = 'composite'): ProvenancedValue {
  const seen = new Set<string>();
  for (const v of values) {
    if (v.kind !== 'actual') {
      throw new ProvenanceError(
        `${label}: cannot sum ${v.kind.toUpperCase()} "${v.label}" into a total of actuals — ` +
          'a projection must never be added to observed holdings',
      );
    }
    const key = v.label.trim().toLowerCase();
    if (seen.has(key)) {
      throw new ProvenanceError(
        `${label}: "${v.label}" appears twice — double-counting is silent and plausible, so it is refused`,
      );
    }
    seen.add(key);
  }

  // The newest as-of in the set: a composite is only as current as its
  // stalest part, but reporting the newest date would overstate freshness —
  // so we report the OLDEST, which is the honest bound.
  const dates = values.map((v) => v.asOf).filter((d): d is string => !!d).sort();

  return {
    label,
    amount: values.reduce((s, v) => s + v.amount, 0),
    kind: 'derived',
    source,
    asOf: dates.length ? dates[0] : null,
    inputs: values.map((v) => v.label),
  };
}

/** Short marker for the UI. Kept terse — it sits beside a number, not in prose. */
export function kindLabel(kind: ValueKind): string {
  switch (kind) {
    case 'actual':
      return 'actual';
    case 'derived':
      return 'computed';
    case 'forecast':
      return 'projected';
  }
}

/**
 * One line explaining where a number came from, for a tooltip or caption.
 * Every displayed figure should be able to answer this.
 */
export function explain(v: ProvenancedValue): string {
  switch (v.kind) {
    case 'actual':
      return `Observed from ${v.source}${v.asOf ? ` as of ${v.asOf}` : ''}.`;
    case 'derived':
      return `Computed from ${v.inputs?.join(', ')}.`;
    case 'forecast':
      return `Projected, assuming ${v.assumptions?.join('; ')}.`;
  }
}

/**
 * Refresh cadence per source. Automated feeds re-fetch daily; anything a
 * human has to upload is monthly — the user's own split ("reload and update
 * the data every month for manual ones and daily for automated ones").
 */
export interface SourceSpec {
  name: string;
  mode: 'automatic' | 'manual';
  refreshDays: number;
  note: string;
}

export const SOURCES: SourceSpec[] = [
  { name: 'NSE index valuations', mode: 'automatic', refreshDays: 1, note: 'Nifty segment P/E, P/B, dividend yield' },
  { name: 'multpl S&P 500', mode: 'automatic', refreshDays: 1, note: 'Trailing P/E and Shiller CAPE' },
  { name: 'US Treasury daily curve', mode: 'automatic', refreshDays: 1, note: '10-year yield' },
  { name: 'BIS WS_EER', mode: 'automatic', refreshDays: 30, note: 'INR real effective exchange rate; published monthly' },
  { name: 'AMFI NAV', mode: 'automatic', refreshDays: 1, note: 'Mutual fund NAVs, ISIN-keyed' },
  { name: 'INDmoney MCP', mode: 'automatic', refreshDays: 1, note: 'US stocks/ETFs AND Indian mutual funds; live valuation only, no acquisition dates' },
  { name: 'CAS statement', mode: 'manual', refreshDays: 30, note: 'The only source of per-lot acquisition dates' },
  { name: 'Groww export', mode: 'manual', refreshDays: 30, note: 'Cost basis for demat rows CAS reports as 0.00' },
];

/** True when a value has aged past its source's refresh cadence. */
export function isStale(v: ProvenancedValue, spec: SourceSpec, now: Date = new Date()): boolean {
  if (!v.asOf) return false; // undated values can't be judged; don't cry wolf
  const age = (now.getTime() - new Date(v.asOf).getTime()) / 86_400_000;
  return age > spec.refreshDays;
}
