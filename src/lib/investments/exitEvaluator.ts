// src/lib/investments/exitEvaluator.ts
// ─────────────────────────────────────────────────────────────────────────────
// Should this position be sold? Evaluated POST-TAX, or not at all.
//
// PURE — no I/O. Directly unit-testable, same discipline as goals.ts. This is
// the module most worth heavy coverage: a wrong rate or gate here produces a
// confident ₹ figure that could drive a real, irreversible decision.
//
// 🔒 SUGGESTS ONLY. Nothing here places, schedules or authorises a trade.
// CLAUDE.md rule 23.
//
// ── The order of checks is the design ────────────────────────────────────
// Each gate can end the evaluation, and they run in this order for a reason:
//
//   1. HISTORY → refuse, or reconstruct. Two different conditions:
//      lots < units means purchases are MISSING and the cost of the unexplained
//      units is unknowable — refuse, because a plausible wrong number is worse
//      than a refusal. lots > units means a REDEMPTION is missing, which FIFO
//      resolves exactly (oldest units go first), so the surviving lots are
//      reconstructed and the inference is flagged.
//   2. LEGAL LOCK → refuse. ELSS units inside 3 years cannot be sold at any
//      price. Returning a hurdle calculation for them would be advice the user
//      physically cannot act on.
//   3. ECONOMIC LOCK → hold. An original-issue SGB CAN be sold and shouldn't:
//      selling forfeits a tax exemption worth more than any plausible signal.
//   4. CLOCK PROXIMITY → wait. Selling at month 23 of a 24-month gate pays
//      slab rate instead of 12.5%. "Wait 40 days" beats "sell" by a wide
//      margin and is invisible unless you look for it.
//   5. HURDLE → only now does the signal matter, and only net of tax and cost.
//
// ── Rates are jurisdiction facts, not opinions ───────────────────────────
// Every rate below is a named constant with its statutory basis in a comment,
// so a Budget change is a one-line edit and an audit is possible. They are
// current as at FY 2026-27 and must be re-checked each Budget.
// ─────────────────────────────────────────────────────────────────────────────

import { Holding, TaxLot, survivingLotsFifo } from './holdings';

// ── Statutory rates ──────────────────────────────────────────────────────

/** §112A: long-term gains on STT-paid equity and equity MF. */
export const INDIA_LTCG_RATE = 0.125;
/** §112A exemption, per financial year, use-it-or-lose-it. */
export const INDIA_LTCG_EXEMPTION = 125_000;
/** §111A: short-term on STT-paid equity and equity MF. */
export const INDIA_STCG_RATE = 0.20;
/** Listed equity / equity MF become long-term after 12 months. */
export const INDIA_LONG_TERM_DAYS = 365;

/** US equity needs TWENTY-FOUR months — double India's, and easily missed. */
export const US_LONG_TERM_DAYS = 730;
export const US_LTCG_RATE = 0.125;
/**
 * Short-term US gains are taxed at slab, not a flat rate. 30% is the top-slab
 * assumption and is stated as an ASSUMPTION wherever a figure is shown — the
 * app does not know the user's slab and must not pretend to.
 */
export const US_STCG_ASSUMED_SLAB = 0.30;

// ── Transaction costs ────────────────────────────────────────────────────

/** Groww: ₹0 delivery brokerage, ₹20 + GST per scrip on the SELL side only. */
export const INDIA_DP_CHARGE = 20;
export const GST_RATE = 0.18;
/** STT on delivery sell. */
export const INDIA_STT_RATE = 0.001;
/** Exchange + SEBI + stamp, rolled together — immaterial individually. */
export const INDIA_MISC_RATE = 0.0004;

/** INDmoney: 0.25% capped at $35, plus FX on the way back. */
export const US_BROKERAGE_RATE = 0.0025;
export const US_BROKERAGE_CAP_USD = 35;
/** FX markup on repatriation. The dominant US exit cost. */
export const US_FX_MARKUP_RATE = 0.01;

/** Inside this many days of a gate, waiting is worth surfacing. */
export const CLOCK_PROXIMITY_DAYS = 90;

export type InstrumentKind = 'india_mf' | 'india_equity' | 'us_equity' | 'sgb';

export type Verdict =
  | 'cannot_evaluate'
  | 'legally_locked'
  | 'economically_locked'
  | 'wait_for_gate'
  | 'hold'
  | 'consider_exit';

export interface ExitInputs {
  holding: Holding;
  kind: InstrumentKind;
  /** ELSS carries a 3-year lock PER INSTALMENT. */
  isElss?: boolean;
  /** Live price. Value is always derived, never taken from a statement. */
  price: number;
  /** ISO date to evaluate as at. */
  asOf: string;
  /** §112A headroom already consumed this financial year. */
  exemptionUsedThisFy?: number;
  /** MF exit load, e.g. 0.01 for 1% if redeemed inside `exitLoadDays`. */
  exitLoadRate?: number;
  exitLoadDays?: number;
  /** SGB only. `unknown` is treated as `secondary` — the cautious reading. */
  sgb?: { acquisitionRoute: 'original_issue' | 'secondary' | 'unknown'; maturityDate: string };
  /** The tilt engine's annual edge from switching, e.g. 0.02 for 2%/yr. */
  expectedAnnualEdge?: number;
  /** Years the money would stay invested after switching. */
  remainingHorizonYears?: number;
  usdInr?: number;
}

export interface LotSlice {
  acquiredOn: string;
  units: number;
  costPerUnit: number;
  heldDays: number;
  isLongTerm: boolean;
}

export interface ExitEvaluation {
  verdict: Verdict;
  /** One sentence, always. Never a bare "sell". */
  headline: string;
  detail: string;
  sellableUnits: number;
  lockedUnits: number;
  /** When locked units become free, soonest first. */
  unlockSchedule: { date: string; units: number }[];
  grossProceeds: number;
  costBasis: number;
  longTermGain: number;
  shortTermGain: number;
  taxInr: number;
  exemptionApplied: number;
  costs: { dpAndBrokerage: number; statutory: number; exitLoad: number; fx: number; total: number };
  netProceeds: number;
  /** What switching must earn to be worth it. */
  hurdleInr: number;
  expectedBenefitInr: number;
  clearsHurdle: boolean;
  clock?: { daysToGate: number; taxIfSoldNow: number; taxIfWaited: number; savingInr: number };
  assumptions: string[];
}

const DAY = 86_400_000;

export function daysBetween(fromIso: string, toIso: string): number {
  const a = new Date(`${fromIso}T00:00:00Z`).getTime();
  const b = new Date(`${toIso}T00:00:00Z`).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.floor((b - a) / DAY);
}

function addYears(iso: string, years: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.toISOString().slice(0, 10);
}

/** Indian FY runs April–March; §112A headroom resets on 1 April. */
export function financialYearOf(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  const y = d.getUTCFullYear();
  const startYear = d.getUTCMonth() >= 3 ? y : y - 1;
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

function isUsKind(kind: InstrumentKind): boolean {
  return kind === 'us_equity';
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function longTermDays(kind: InstrumentKind): number {
  return kind === 'us_equity' ? US_LONG_TERM_DAYS : INDIA_LONG_TERM_DAYS;
}

/**
 * Splits a holding into FIFO lots with their holding periods.
 *
 * Oldest first — which is both the statutory ordering for Indian equity and
 * the ordering that maximises the long-term share.
 */
export function fifoSlices(lots: TaxLot[], asOf: string, kind: InstrumentKind): LotSlice[] {
  const gate = longTermDays(kind);
  return lots
    .filter((l) => l.units > 0)
    .slice()
    .sort((a, b) => a.acquiredOn.localeCompare(b.acquiredOn))
    .map((l) => {
      const heldDays = daysBetween(l.acquiredOn, asOf);
      return {
        acquiredOn: l.acquiredOn,
        units: l.units,
        costPerUnit: l.navAtPurchase ?? (l.amountInr && l.units ? l.amountInr / l.units : 0),
        heldDays,
        isLongTerm: heldDays >= gate,
      };
    });
}

/**
 * ELSS locks each INSTALMENT for three years from its own allotment date, not
 * the folio as a whole. A SIP therefore has a rolling frontier of locked and
 * free units, and treating the fund as one unit would be wrong in both
 * directions — blocking sellable units and permitting locked ones.
 */
export function elssLockState(
  slices: LotSlice[],
  asOf: string,
): { free: number; locked: number; schedule: { date: string; units: number }[] } {
  let free = 0;
  let locked = 0;
  const schedule: { date: string; units: number }[] = [];

  for (const s of slices) {
    const unlockOn = addYears(s.acquiredOn, 3);
    if (unlockOn <= asOf) free += s.units;
    else {
      locked += s.units;
      schedule.push({ date: unlockOn, units: s.units });
    }
  }
  schedule.sort((a, b) => a.date.localeCompare(b.date));
  return { free, locked, schedule };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * The whole evaluation. Returns a REASONED answer in every case, including
 * "hold" — the absence of an alert is not an answer the user can act on.
 */
export function evaluateExit(input: ExitInputs): ExitEvaluation {
  const {
    holding, kind, price, asOf,
    isElss = false,
    exemptionUsedThisFy = 0,
    exitLoadRate = 0, exitLoadDays = 0,
    expectedAnnualEdge = 0, remainingHorizonYears = 0,
    usdInr = 88,
  } = input;

  const assumptions: string[] = [];
  const empty = {
    sellableUnits: 0, lockedUnits: 0, unlockSchedule: [] as { date: string; units: number }[],
    grossProceeds: 0, costBasis: 0, longTermGain: 0, shortTermGain: 0,
    taxInr: 0, exemptionApplied: 0,
    costs: { dpAndBrokerage: 0, statutory: 0, exitLoad: 0, fx: 0, total: 0 },
    netProceeds: 0, hurdleInr: 0, expectedBenefitInr: 0, clearsHurdle: false,
  };

  // ── 1. History check — two different conditions, one dead end ──
  //
  //   lots < units  → purchases are MISSING. The cost basis of the unexplained
  //                   units is unknowable, so FIFO would be arithmetic on a
  //                   fiction. Refuse.
  //   lots > units  → a REDEMPTION is missing (purchases-only source). Indian
  //                   MFs are taxed FIFO and units are fungible, so which lots
  //                   survive is determined, not guessed. Reconstruct and
  //                   proceed, flagging the inference.
  //
  // Treating both as "cannot evaluate" wrote off three schemes whose tax was
  // fully derivable.
  const lotUnits = holding.lots.reduce((s, l) => s + l.units, 0);

  if (holding.lots.length === 0) {
    // ── No lots, but the window may still settle it ──
    // When the EARLIEST possible acquisition is still inside the long-term
    // gate, every unit is short-term whatever the exact dates were. Paired
    // with a holding-level cost basis that is a complete tax answer, reached
    // without inventing a date.
    const w = holding.acquiredWindow;
    const basis = holding.costBasis?.value ?? null;
    if (w && basis !== null) {
      const gate = longTermDays(kind);
      const longestHeld = daysBetween(w.earliest, asOf);

      const shortestHeld = daysBetween(w.latest, asOf);

      // ── Mirror case: the window can prove LONG-term too ──
      // If even the NEWEST possible acquisition is already past the gate, every
      // unit is long-term — again regardless of the exact dates. This is what a
      // demat transfer-in date gives: shares were bought BEFORE they were
      // transferred, so the transfer date is an upper bound on acquisition and
      // therefore a LOWER bound on holding period.
      if (shortestHeld >= gate) {
        const gross = holding.units.value * price;
        const gain = gross - basis;
        const exemptionLeft2 = Math.max(0, INDIA_LTCG_EXEMPTION - exemptionUsedThisFy);
        const applied = isUsKind(kind) ? 0 : Math.min(Math.max(gain, 0), exemptionLeft2);
        const rate = isUsKind(kind) ? US_LTCG_RATE : INDIA_LTCG_RATE;
        const tax = gain > 0 ? Math.max(0, gain - applied) * rate : 0;

        return {
          ...empty,
          verdict: 'hold',
          headline: `Long-term already — ${(rate * 100).toFixed(1)}% applies, not the short-term rate.`,
          detail:
            `${w.note ?? `Held since no later than ${w.latest}`}, so even the newest unit is ` +
            `${shortestHeld} days old against a ${Math.round(gate / 30)}-month gate. ` +
            `Selling would realise about ₹${Math.round(Math.max(gain, 0)).toLocaleString('en-IN')} of long-term gain` +
            (applied > 0 ? `, of which ₹${Math.round(applied).toLocaleString('en-IN')} is covered by the §112A exemption` : '') +
            `, taxed about ₹${Math.round(tax).toLocaleString('en-IN')}.`,
          sellableUnits: round(holding.units.value),
          grossProceeds: round(gross),
          costBasis: round(basis),
          longTermGain: round(gain),
          taxInr: round(tax),
          exemptionApplied: round(applied),
          assumptions: [
            ...assumptions,
            `Holding period is bounded by a stated date (${w.source}), not per-lot history — enough to ` +
            'establish long-term status, but the cost basis is the holding as a whole rather than per lot.',
          ],
        };
      }

      if (longestHeld < gate) {
        const gross = holding.units.value * price;
        const gain = gross - basis;
        const rate = isUsKind(kind) ? US_STCG_ASSUMED_SLAB : INDIA_STCG_RATE;
        const tax = gain > 0 ? gain * rate : 0;
        const ltFrom = addDays(w.latest, gate);

        return {
          ...empty,
          verdict: 'hold',
          headline: `Everything here is short-term until at least ${ltFrom}.`,
          detail:
            `Acquired ${w.note ?? `between ${w.earliest} and ${w.latest}`}, so even the oldest unit is ` +
            `${longestHeld} days old against a ${Math.round(gate / 30)}-month gate — the exact dates cannot change that. ` +
            `Selling now would tax roughly ₹${Math.round(Math.max(gain, 0)).toLocaleString('en-IN')} of gain at ` +
            `${(rate * 100).toFixed(0)}%, about ₹${Math.round(tax).toLocaleString('en-IN')}. ` +
            `Long-term treatment begins ${ltFrom} at the latest.`,
          sellableUnits: round(holding.units.value),
          grossProceeds: round(gross),
          costBasis: round(basis),
          shortTermGain: round(gain),
          taxInr: round(tax),
          assumptions: [
            ...assumptions,
            `Acquisition window is stated, not per-lot (${w.source}). Gains are computed on the holding as a whole.`,
            ...(isUsKind(kind) ? ['US short-term gains are taxed at slab; 30% assumed as the top slab, not your actual rate.'] : []),
          ],
        };
      }
    }

    return {
      ...empty,
      verdict: 'cannot_evaluate',
      headline: 'Not enough history to work out the tax on this.',
      detail:
        'No acquisition dates are recorded, so holding period and cost basis cannot be established. ' +
        'Import a statement with transaction dates, or record when it was bought.',
      assumptions,
    };
  }

  if (lotUnits < holding.units.value - 0.01) {
    return {
      ...empty,
      verdict: 'cannot_evaluate',
      headline: 'Not enough history to work out the tax on this.',
      detail:
        `Recorded purchases account for ${lotUnits.toFixed(3)} units against a holding of ` +
        `${holding.units.value.toFixed(3)} — ${(holding.units.value - lotUnits).toFixed(3)} units have no ` +
        'known cost. FIFO on a partial history would give a confident but wrong figure, so nothing is computed.',
      assumptions,
    };
  }

  const workingLots =
    lotUnits > holding.units.value + 0.01
      ? survivingLotsFifo(holding.lots, holding.units.value)
      : holding.lots;

  if (workingLots !== holding.lots) {
    assumptions.push(
      `${(lotUnits - holding.units.value).toFixed(3)} units were redeemed and the redemption is not in the ` +
      'imported history; the oldest lots were treated as sold, per FIFO. Acquisition dates are therefore ' +
      'reliable but the realised gain on that sale is unknown.',
    );
  }

  const slices = fifoSlices(workingLots, asOf, kind);

  // ── 2. Legal lock → refuse ──
  let sellable = holding.units.value;
  let locked = 0;
  let schedule: { date: string; units: number }[] = [];

  if (isElss) {
    const st = elssLockState(slices, asOf);
    sellable = st.free;
    locked = st.locked;
    schedule = st.schedule;

    if (sellable <= 0) {
      return {
        ...empty,
        verdict: 'legally_locked',
        headline: 'Every unit is still inside its ELSS three-year lock-in.',
        detail:
          `${locked.toFixed(3)} units are locked. The earliest release is ${schedule[0]?.date ?? 'unknown'}. ` +
          'ELSS locks each instalment separately from its own allotment date, so units free up gradually.',
        lockedUnits: round(locked),
        unlockSchedule: schedule.slice(0, 6),
        assumptions,
      };
    }
    assumptions.push('ELSS lock-in applied per instalment, three years from each allotment date.');
  }

  // ── 3. Economic lock → hold ──
  if (kind === 'sgb' && input.sgb) {
    const route = input.sgb.acquisitionRoute;
    const daysToMaturity = daysBetween(asOf, input.sgb.maturityDate);
    if (route === 'original_issue' && daysToMaturity > 0) {
      const gross = holding.units.value * price;
      const basis = slices.reduce((s, x) => s + x.units * x.costPerUnit, 0);
      return {
        ...empty,
        verdict: 'economically_locked',
        headline: 'Hold to maturity — selling early forfeits a full tax exemption.',
        detail:
          `Subscribed at original issue and held to ${input.sgb.maturityDate}, the entire gain is exempt. ` +
          `Selling now makes roughly ₹${Math.round(gross - basis).toLocaleString('en-IN')} of gain taxable. ` +
          `${Math.ceil(daysToMaturity / 30)} months remain. This is not a legal lock — it can be sold; it should not be.`,
        sellableUnits: round(holding.units.value),
        grossProceeds: round(gross),
        costBasis: round(basis),
        assumptions: [...assumptions, 'SGB exemption assumes original-issue subscription held to maturity (Finance Act 2026).'],
      };
    }
    if (route === 'unknown') {
      assumptions.push('SGB acquisition route unknown — treated as secondary market, i.e. taxable. Record the route to refine this.');
    }
  }

  // ── FIFO consumption over the sellable units ──
  let remaining = sellable;
  let gross = 0;
  let basis = 0;
  let ltGain = 0;
  let stGain = 0;
  let exitLoadUnits = 0;
  let nearestGateDays: number | null = null;
  let nearestGateGain = 0;

  for (const s of slices) {
    if (remaining <= 0) break;
    const take = Math.min(s.units, remaining);
    remaining -= take;

    const proceeds = take * price;
    const cost = take * s.costPerUnit;
    gross += proceeds;
    basis += cost;
    if (s.isLongTerm) ltGain += proceeds - cost;
    else {
      stGain += proceeds - cost;
      const toGate = longTermDays(kind) - s.heldDays;
      if (toGate > 0 && (nearestGateDays === null || toGate < nearestGateDays)) {
        nearestGateDays = toGate;
      }
      if (toGate > 0 && toGate <= CLOCK_PROXIMITY_DAYS) nearestGateGain += proceeds - cost;
    }
    if (exitLoadDays > 0 && s.heldDays < exitLoadDays) exitLoadUnits += take;
  }

  // ── Tax ──
  const isUs = kind === 'us_equity';
  const exemptionLeft = Math.max(0, INDIA_LTCG_EXEMPTION - exemptionUsedThisFy);

  let ltTax = 0;
  let exemptionApplied = 0;
  if (ltGain > 0) {
    if (isUs) {
      // No exemption floor on foreign assets — a real asymmetry, easily missed.
      ltTax = ltGain * US_LTCG_RATE;
      assumptions.push('US long-term gains get no ₹1.25L exemption — that relief is §112A, domestic only.');
    } else {
      exemptionApplied = Math.min(ltGain, exemptionLeft);
      ltTax = Math.max(0, ltGain - exemptionApplied) * INDIA_LTCG_RATE;
      assumptions.push(
        `₹${Math.round(exemptionApplied).toLocaleString('en-IN')} of the §112A exemption applied ` +
        `(₹${Math.round(exemptionLeft).toLocaleString('en-IN')} was available in FY ${financialYearOf(asOf)}).`,
      );
    }
  }

  const stTax = stGain > 0 ? stGain * (isUs ? US_STCG_ASSUMED_SLAB : INDIA_STCG_RATE) : 0;
  if (isUs && stGain > 0) {
    assumptions.push('US short-term gains are taxed at slab; 30% assumed as the top slab, not your actual rate.');
  }
  const tax = ltTax + stTax;

  // ── Costs ──
  let dpAndBrokerage = 0;
  let statutory = 0;
  let fx = 0;
  if (isUs) {
    const brokerage = Math.min(gross * US_BROKERAGE_RATE, US_BROKERAGE_CAP_USD * usdInr);
    dpAndBrokerage = brokerage;
    fx = gross * US_FX_MARKUP_RATE;
    assumptions.push('US exit includes an FX markup on repatriation — the dominant cost, and absent from any Indian exit.');
  } else {
    dpAndBrokerage = INDIA_DP_CHARGE * (1 + GST_RATE);
    statutory = gross * (INDIA_STT_RATE + INDIA_MISC_RATE);
  }
  const exitLoad = exitLoadUnits * price * exitLoadRate;
  const totalCosts = dpAndBrokerage + statutory + fx + exitLoad;

  const net = gross - tax - totalCosts;

  // ── 4. Clock proximity ──
  if (nearestGateDays !== null && nearestGateDays <= CLOCK_PROXIMITY_DAYS && nearestGateGain > 0) {
    const nowRate = isUs ? US_STCG_ASSUMED_SLAB : INDIA_STCG_RATE;
    const laterRate = isUs ? US_LTCG_RATE : INDIA_LTCG_RATE;
    const saving = nearestGateGain * (nowRate - laterRate);
    if (saving > 0) {
      return {
        ...empty,
        verdict: 'wait_for_gate',
        headline: `Waiting ${nearestGateDays} days would cut the tax by about ₹${Math.round(saving).toLocaleString('en-IN')}.`,
        detail:
          `Part of this holding is ${nearestGateDays} days short of the ` +
          `${isUs ? '24-month' : '12-month'} long-term gate. Selling now taxes that slice at ` +
          `${(nowRate * 100).toFixed(1)}% instead of ${(laterRate * 100).toFixed(1)}%.`,
        sellableUnits: round(sellable),
        lockedUnits: round(locked),
        unlockSchedule: schedule.slice(0, 6),
        grossProceeds: round(gross),
        costBasis: round(basis),
        longTermGain: round(ltGain),
        shortTermGain: round(stGain),
        taxInr: round(tax),
        exemptionApplied: round(exemptionApplied),
        costs: {
          dpAndBrokerage: round(dpAndBrokerage), statutory: round(statutory),
          exitLoad: round(exitLoad), fx: round(fx), total: round(totalCosts),
        },
        netProceeds: round(net),
        clock: {
          daysToGate: nearestGateDays,
          taxIfSoldNow: round(nearestGateGain * nowRate),
          taxIfWaited: round(nearestGateGain * laterRate),
          savingInr: round(saving),
        },
        assumptions,
      };
    }
  }

  // ── 5. The hurdle ──
  const hurdle = tax + totalCosts;
  const benefit = net * expectedAnnualEdge * remainingHorizonYears;
  const clears = benefit > hurdle && hurdle > 0;

  const base = {
    sellableUnits: round(sellable),
    lockedUnits: round(locked),
    unlockSchedule: schedule.slice(0, 6),
    grossProceeds: round(gross),
    costBasis: round(basis),
    longTermGain: round(ltGain),
    shortTermGain: round(stGain),
    taxInr: round(tax),
    exemptionApplied: round(exemptionApplied),
    costs: {
      dpAndBrokerage: round(dpAndBrokerage), statutory: round(statutory),
      exitLoad: round(exitLoad), fx: round(fx), total: round(totalCosts),
    },
    netProceeds: round(net),
    hurdleInr: round(hurdle),
    expectedBenefitInr: round(benefit),
    clearsHurdle: clears,
    assumptions,
  };

  if (!clears) {
    return {
      ...base,
      verdict: 'hold',
      // "Hold" is stated with its arithmetic, not implied by silence. The
      // absence of an alert is not something a user can act on or check.
      headline: 'Holding is better, net of tax and cost.',
      detail:
        `Exiting costs ₹${Math.round(hurdle).toLocaleString('en-IN')} ` +
        `(₹${Math.round(tax).toLocaleString('en-IN')} tax + ₹${Math.round(totalCosts).toLocaleString('en-IN')} charges) ` +
        (expectedAnnualEdge > 0 && remainingHorizonYears > 0
          ? `against an expected gain of ₹${Math.round(benefit).toLocaleString('en-IN')} from switching. The switch does not pay for itself.`
          : 'and no switching edge has been supplied, so there is nothing to weigh it against.'),
    };
  }

  return {
    ...base,
    verdict: 'consider_exit',
    headline: `Exiting could be worth about ₹${Math.round(benefit - hurdle).toLocaleString('en-IN')} net.`,
    detail:
      `₹${Math.round(net).toLocaleString('en-IN')} would land after ₹${Math.round(tax).toLocaleString('en-IN')} tax ` +
      `and ₹${Math.round(totalCosts).toLocaleString('en-IN')} charges. The expected benefit of ` +
      `₹${Math.round(benefit).toLocaleString('en-IN')} clears that hurdle. This is a suggestion to weigh, not an instruction.`,
  };
}
