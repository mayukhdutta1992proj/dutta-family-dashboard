// src/app/api/investments/us-allocation/route.ts
// Returns this month's contribution plan -- the India sleeve and the US
// sleeve -- split across the EXISTING holdings recorded in the ledger.
//
// This route makes NO broker call. INDmoney is a holdings source, imported on
// the Holdings page; this page is fresh money only (rule 33). Reading the
// ledger instead means a contribution plan can no longer fail because a broker
// round trip was slow.
//
// 🔒 Read-only. Suggestion only — no order is ever placed. See CLAUDE.md rule 23.

import { NextRequest, NextResponse } from 'next/server';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import { US_TARGET, UsHolding, planUsContribution } from '@/lib/investments/usAllocation';
import { fetchNseSegments, fetchSp500Pe, isFailure } from '@/lib/investments/marketData';
import { modulateUsTarget, relativeGap, scoreSegments, splitUsTarget } from '@/lib/investments/tiltEngine';
import { IndiaHolding, SEGMENT_LABEL, classifyScheme, planIndiaContribution } from '@/lib/investments/indiaAllocation';
import { Holding, currentValue } from '@/lib/investments/holdings';
import { fetchNavSnapshot, navMap } from '@/lib/investments/navFeed';
import { getAdminDb, withFirestoreRetry } from '@/lib/firebaseAdmin';
import { loadHoldingsLedger } from '@/lib/investments/investmentStore';
import { CommittedThisMonth, ContributionRecord, committedThisMonth, monthKey } from '@/lib/investments/contributions';
import { allocateAcrossSleeves } from '@/lib/investments/manualSplit';

/** Symbols known to be ETFs, used only when the feed does not say. */
const KNOWN_ETFS = new Set([
  'VOO', 'QQQ', 'EWY', 'SPY', 'VTI', 'VT', 'IVV', 'VUG', 'VYM', 'SCHD',
  'ARKK', 'IWM', 'EFA', 'EEM', 'VEA', 'VWO', 'AGG', 'BND', 'GLD', 'SLV',
]);

/**
 * INDmoney's US rows carry NO ticker — only a display name ("Vanguard S&P 500
 * ETF") — so the name is the primary evidence, with the KNOWN_ETFS ticker set
 * kept as a fallback for sources that do supply a symbol.
 */
function classify(symbol: string, declaredType?: string, name?: string): 'etf' | 'stock' {
  const t = (declaredType || '').toLowerCase();
  if (t.includes('etf')) return 'etf';
  if (t.includes('stock') || t.includes('equity') || t.includes('share')) return 'stock';
  // Plain substring tests, deliberately not a regex: a previous version used
  // word-boundary escapes that were written to disk as literal backspace
  // bytes, so the pattern matched nothing and every ETF was filed as a stock
  // — silently, because a regex that matches nothing raises no error.
  const n = (name || '').toLowerCase();
  if (n.includes('etf') || n.includes('index fund') || n.includes('trust')) return 'etf';
  return KNOWN_ETFS.has(symbol.toUpperCase()) ? 'etf' : 'stock';
}




/** Free, keyless USD/INR. Returns null on any failure — never a guessed rate. */
async function fetchUsdInr(): Promise<number | null> {
  try {
    const res = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/INR=X', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      cache: 'no-store',
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    const j = await res.json();
    const price = j?.chart?.result?.[0]?.meta?.regularMarketPrice;
    return typeof price === 'number' && price > 0 ? price : null;
  } catch {
    return null;
  }
}

/**
 * The India sleeve, computed INDEPENDENTLY of any broker connection.
 *
 * 🔴 This used to live inside the INDmoney success path, which meant the
 * 75%-of-the-money India split silently vanished whenever the US broker was
 * unreachable — the majority of the plan gated behind the minority of it.
 * India needs only the monthly amount, the holdings ledger and AMFI NAVs;
 * none of that involves INDmoney. Keep it that way.
 */
async function loadCommittedThisMonth(ledger: Holding[]) {
  // 🔴 READ-ONLY, AND A FAILURE MUST NOT TAKE THE PLAN DOWN. This refines the
  // split; without it the page still works, it just plans as though nothing had
  // been invested yet. Degrading to zero is the honest fallback (rule 36) —
  // and it is also what an untouched month genuinely looks like.
  try {
    const db = getAdminDb();
    const snap = await withFirestoreRetry(() =>
      db.collection('investment_contributions').doc(monthKey(new Date())).get(),
    );
    const currentCostBasis = new Map<string, number | null>(
      ledger.map((h) => [h.key, h.costBasis?.value ?? null] as const),
    );
    return committedThisMonth({
      record: snap.exists ? (snap.data() as ContributionRecord) : null,
      currentCostBasis,
    });
  } catch {
    return {
      notYetInLedgerByKey: new Map<string, number>(),
      committedBySleeve: { india: 0, us_etf: 0, us_stock: 0 },
      totalCommittedInr: 0,
      totalNotYetInLedgerInr: 0,
    } satisfies CommittedThisMonth;
  }
}

async function buildLedgerPlans(
  monthlyAmountInr: number,
  targets: { total: number; etf: number; stock: number },
  segmentStanding: Record<string, 'cheaper' | 'in_line' | 'richer'>,
): Promise<{
  indiaPlan: ReturnType<typeof planIndiaContribution> | null;
  indiaError: string | null;
  usPlan: ReturnType<typeof planUsContribution> | null;
  usError: string | null;
  currentUsValueInr: number;
  usHoldingsCount: number;
  committed: {
    totalInr: number;
    notYetInLedgerInr: number;
    monthTotalInr: number;
    bySleeve: { sleeve: string; alreadyInr: number; targetInr: number; amountInr: number; saturated: boolean }[];
  };
}> {
  const empty = {
    indiaPlan: null,
    usPlan: null,
    currentUsValueInr: 0,
    usHoldingsCount: 0,
    committed: { totalInr: 0, notYetInLedgerInr: 0, monthTotalInr: 0, bySleeve: [] },
  };
  try {
    const ledger = await loadHoldingsLedger();

    if (ledger.length === 0) {
      return {
        ...empty,
        indiaError: 'No holdings recorded yet — add them under Holdings to see the India split.',
        usError: 'No holdings recorded yet — import them under Holdings to see the US split.',
      };
    }

    const navSnapshot = await fetchNavSnapshot();
    const navs = navMap(navSnapshot);

    // 🔴 THIS MONTH'S SAVED CONTRIBUTIONS COUNT TOWARDS A FUND'S CURRENT WEIGHT.
    //
    // Both splits are cash-flow rebalancing: a fund's share is driven by how far
    // BELOW its target the ledger says it sits. Between saving a plan and the
    // next sync the ledger has not moved, so a fund the user just put ₹80,000
    // into still looked as underweight as before and Recalculate suggested
    // topping it up again — arithmetically right, practically wrong, because it
    // answered with information the user had already superseded.
    //
    // Only the part the ledger CANNOT yet see is added; anything already synced
    // is inside `currentValue()` and adding it again would count it twice
    // (rule 62's trap). See committedThisMonth().
    const committed = await loadCommittedThisMonth(ledger);
    const alreadyIn = (key: string) => committed.notYetInLedgerByKey.get(key) ?? 0;

    // 🔴 THE TARGET PERCENTAGES APPLY TO THE MONTH'S TOTAL, NOT TO THIS
    // INSTALMENT (user instruction, 2026-09-06). Splitting only the new money at
    // 80/20 after ₹1,00,000 has already gone into India ends the month at 94%
    // India — following a target in name while missing it in fact. The sleeve
    // FRACTIONS are untouched and still come from the valuation tilt; only the
    // rupees are redirected, toward whichever sleeve is furthest behind where
    // the month should end. See allocateAcrossSleeves().
    const sleeveGaps = allocateAcrossSleeves({
      newAmountInr: monthlyAmountInr,
      targetFractionBySleeve: {
        india: Math.max(0, 1 - targets.total),
        us_etf: targets.etf,
        us_stock: targets.stock,
      },
      alreadyBySleeve: committed.committedBySleeve,
    });
    const sleeveAmount = (s: 'india' | 'us_etf' | 'us_stock') =>
      sleeveGaps.find((g) => g.sleeve === s)?.amountInr ?? 0;
    const indiaSleeveInr = sleeveAmount('india');

    // 🔴 FILTER BY FORM. This mapped EVERY ledger row into the India mutual-fund
    // split — all 38 of them, including the 6 US stocks and the Sovereign Gold
    // Bond, because the only test was `valueInr > 0` and a US row values fine
    // off its stored `lastPrice`. Fresh Indian MF money was being spread across
    // US equities and a gold bond. The portfolio is separate sleeves valued from
    // separate sources (rule 35) and rule 43 says the same about equities —
    // so every consumer must read `form`, never assume the collection is
    // homogeneous.
    const MF_FORMS = new Set<Holding['form']>(['SOA', 'DEMAT']);

    // 🔴 A NEWLY SYNCED HOLDING THAT CANNOT BE PRICED MUST STILL BE REPORTED.
    //
    // Both sleeves ended with `.filter(valueInr > 0)`, which is correct for the
    // arithmetic — a fund with no price cannot be sized — but it dropped the row
    // with no trace. So a fund freshly imported from INDmoney, whose ISIN AMFI
    // has not matched yet or whose price INDmoney did not return, simply never
    // appeared on this page: no row, no exclusion, no explanation. That is
    // indistinguishable from the sync having failed (rules 42, 51).
    const unpriced: { schemeName: string; isin: string | null; why: string; sleeve: 'india' | 'us' }[] = [];
    const whyUnpriced = (h: Holding, sleeve: 'india' | 'us'): string => {
      const units = h.units?.value;
      if (typeof units !== 'number' || !Number.isFinite(units) || units <= 0) {
        return 'Imported, but with no unit count yet — it will be sized once a source reports units.';
      }
      return sleeve === 'india'
        ? 'Imported, but no AMFI NAV has matched this ISIN yet, so it cannot be sized this month.'
        : 'Imported, but INDmoney returned no price for it, so it cannot be sized this month.';
    };

    const indiaHoldings: IndiaHolding[] = ledger
      .filter((h) => MF_FORMS.has(h.form))
      .map((h) => ({
        schemeName: h.schemeName,
        // The registrar's own name for this ISIN. Surfaced in brackets when
        // it differs — a fund rename (ICICI "Equity & Debt" -> "Aggressive
        // Hybrid") otherwise looks like a mismatched holding.
        altName: navSnapshot.byIsin[h.isin]?.schemeName ?? null,
        isin: h.isin,
        // The ledger keys on scheme, not folio (holdings.ts rule 3), so a row
        // can span several folios. Name one only when it is unambiguous.
        folioNo: h.folios.length === 1 ? h.folios[0].folioNo : null,
        valueInr: (currentValue(h, navs) ?? 0) + alreadyIn(h.key),
      }))
      .filter((h) => h.valueInr > 0);

    for (const h of ledger.filter((x) => MF_FORMS.has(x.form))) {
      if (((currentValue(h, navs) ?? 0) + alreadyIn(h.key)) <= 0) {
        unpriced.push({ schemeName: h.schemeName, isin: h.isin, why: whyUnpriced(h, 'india'), sleeve: 'india' });
      }
    }

    // The US sleeve, read from the SAME ledger rather than live from the broker.
    //
    // 🔴 This page is FRESH MONEY ONLY (rule 33) and INDmoney is a HOLDINGS
    // source — so calling it from here was the wrong layer entirely. It also
    // made a contribution plan fail for a reason that had nothing to do with
    // contributions: a slow broker round trip tripped the 10s MCP timeout and
    // the page announced "Could not reach INDmoney", on a screen that shows no
    // holdings at all. US rows are imported to the ledger (rule 33), so the
    // current weights this split needs are already here, valued off
    // `lastPrice` because AMFI covers Indian mutual funds only (rule 45).
    const usHoldings: UsHolding[] = ledger
      .filter((h) => h.form === 'US')
      .map((h) => ({
        symbol: h.schemeName,
        // The ledger key travels with the row so a contribution can be recorded
        // against the HOLDING; `symbol` is a display name, not a valid key.
        key: h.key,
        kind: classify(h.schemeName, undefined, h.schemeName),
        valueInr: (currentValue(h, navs) ?? 0) + alreadyIn(h.key),
      }))
      .filter((h) => h.valueInr > 0);

    for (const h of ledger.filter((x) => x.form === 'US')) {
      if (((currentValue(h, navs) ?? 0) + alreadyIn(h.key)) <= 0) {
        unpriced.push({ schemeName: h.schemeName, isin: h.isin, why: whyUnpriced(h, 'us'), sleeve: 'us' });
      }
    }

    const usdInr = await fetchUsdInr();
    const usPlan =
      usHoldings.length > 0
        ? planUsContribution({
            monthlyAmountInr,
            holdings: usHoldings,
            usdInr,
            targets,
            sleeveOverrides: { etfInr: sleeveAmount('us_etf'), stockInr: sleeveAmount('us_stock') },
          })
        : null;

    const indiaPlan =
      indiaHoldings.length > 0
        ? planIndiaContribution({ sleeveInr: indiaSleeveInr, holdings: indiaHoldings, segmentStanding })
        : null;

    // Surfaced through the SAME channel the page already renders, so an
    // unpriced new holding reads as "held, not topped up, and here is why"
    // rather than being absent.
    if (indiaPlan) {
      for (const u of unpriced.filter((x) => x.sleeve === 'india')) {
        const seg = classifyScheme(u.schemeName);
        indiaPlan.excluded.push({
          schemeName: u.schemeName,
          isin: u.isin,
          segment: seg,
          segmentLabel: SEGMENT_LABEL[seg],
          why: u.why,
        });
      }
    }
    if (usPlan) {
      for (const u of unpriced.filter((x) => x.sleeve === 'us')) {
        usPlan.warnings.push(`${u.schemeName}: ${u.why}`);
      }
    }

    return {
      indiaPlan,
      indiaError:
        indiaHoldings.length > 0
          ? null
          : 'Holdings are recorded but none matched a live NAV, so no India split could be built.',
      usPlan,
      usError: usPlan ? null : 'No US holdings in the ledger yet — import them from the Holdings page to see the US split.',
      currentUsValueInr: usHoldings.reduce((s, h) => s + h.valueInr, 0),
      usHoldingsCount: usHoldings.length,
      committed: {
        totalInr: committed.totalCommittedInr,
        notYetInLedgerInr: committed.totalNotYetInLedgerInr,
        monthTotalInr: committed.totalCommittedInr + monthlyAmountInr,
        bySleeve: sleeveGaps.map((g) => ({
          sleeve: g.sleeve,
          alreadyInr: Math.round(g.alreadyInr),
          targetInr: Math.round(g.targetInr),
          amountInr: g.amountInr,
          saturated: g.saturated,
        })),
      },
    };
  } catch {
    // 🔴 Distinguish "could not read" from "nothing there" (rule 36). Both
    // sleeves come from one read, so one failure means both are unknown —
    // never report an empty plan as though the ledger were empty.
    return {
      ...empty,
      indiaError: 'Could not read your holdings just now, so the India split is not shown. This is usually transient.',
      usError: 'Could not read your holdings just now, so the US split is not shown. This is usually transient.',
    };
  }
}

/** Live valuation read: segment standings, and the modulated US target. */
async function resolveTilt(): Promise<{
  targets: { total: number; etf: number; stock: number };
  tilt: unknown;
  segmentStanding: Record<string, 'cheaper' | 'in_line' | 'richer'>;
}> {
  const segmentStanding: Record<string, 'cheaper' | 'in_line' | 'richer'> = {};
  let targets: { total: number; etf: number; stock: number } = US_TARGET;
  let tilt: unknown = null;
  try {
    const [segs, spPe] = await Promise.all([fetchNseSegments(), fetchSp500Pe()]);
    if (!isFailure(segs)) {
      for (const r of scoreSegments(segs.value)) segmentStanding[r.name] = r.standing;
    }
    const niftyPe = isFailure(segs) ? null : segs.value['NIFTY 50']?.pe ?? null;
    const sp = isFailure(spPe) ? null : spPe.value;
    if (niftyPe && sp) {
      const gap = relativeGap(sp, niftyPe);
      const mod = modulateUsTarget(gap.band, US_TARGET.total);
      targets = splitUsTarget(mod.base);
      tilt = { ...mod, deviation: gap.deviation, niftyPe, sp500Pe: sp };
    }
  } catch {
    // targets stays neutral — a stale tilt is worse than no tilt
  }
  return { targets, tilt, segmentStanding };
}

export async function GET(request: NextRequest) {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }

  const monthly = Number(request.nextUrl.searchParams.get('monthly') || '0');
  if (!Number.isFinite(monthly) || monthly < 0) {
    return NextResponse.json({ error: 'Invalid monthly amount.' }, { status: 400 });
  }

  // Valuation and the India split are resolved FIRST and unconditionally —
  // neither depends on a broker connection.
  const { targets, tilt, segmentStanding } = await resolveTilt();
  // The India sleeve is no longer `monthly × (1 − usTarget)` — it is whatever
  // closes the month's gap to that share. buildLedgerPlans() decides it, since
  // only it knows what the month already holds.
  const { indiaPlan, indiaError, usPlan, usError, currentUsValueInr, usHoldingsCount, committed } =
    await buildLedgerPlans(monthly, targets, segmentStanding);

  return NextResponse.json({
    targets,
    neutralTargets: US_TARGET,
    tilt,
    indiaPlan,
    indiaError,
    plan: usPlan,
    usError,
    currentUsValueInr,
    holdingsCount: usHoldingsCount,
    /** What is already saved for this month, and how much of it the ledger has
     *  not caught up with. Surfaced so the split can explain itself. */
    committed,
    asOf: new Date().toISOString(),
  });
}

