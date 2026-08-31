// src/app/api/investments/exit/route.ts
// Post-tax exit evaluation for every recorded holding.
//
// GET ?edge=0.02&horizon=5  — `edge` is the assumed annual advantage of
// switching, `horizon` the years the money would stay invested. Both are
// ASSUMPTIONS and are echoed back so no figure is presented without them.
//
// 🔒 SUGGESTS ONLY. No order, transfer or payment path exists here or
// anywhere in this feature. CLAUDE.md rule 23.

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb, withFirestoreRetry } from '@/lib/firebaseAdmin';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import { Holding, currentValue } from '@/lib/investments/holdings';
import { fetchNavSnapshot, navMap } from '@/lib/investments/navFeed';
import { InstrumentKind, evaluateExit, financialYearOf } from '@/lib/investments/exitEvaluator';

const COLLECTION = 'investment_holdings';

/** ELSS carries a statutory lock; nothing else here does. */
function isElss(name: string): boolean {
  return /\bELSS\b|tax\s*saver/i.test(name);
}

function classify(h: Holding): InstrumentKind {
  if (h.form === 'US') return 'us_equity';
  // Form first; the name check remains for rows imported before SGB had one.
  if (h.form === 'SGB') return 'sgb';
  if (/sovereign\s+gold|\bSGB\b|GOVT OF INDIA.*GOLD/i.test(h.schemeName)) return 'sgb';
  if (h.form === 'EQUITY') return 'india_equity';
  return 'india_mf';
}

export async function GET(request: NextRequest) {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }

  // 🔴 EDGE DEFAULTS TO ZERO, AND THAT IS THE POINT.
  //
  // A first cut defaulted to 2%/yr over 5 years. On this portfolio that
  // produced NINE "consider exit" suggestions out of 21 holdings — because an
  // invented 2% compounded over 5 years trivially clears a few thousand rupees
  // of tax on almost any position. The app would have been recommending the
  // user liquidate half their portfolio on the strength of a number nobody
  // measured.
  //
  // No measured edge means no case for exiting. With `edge` absent, every
  // evaluable holding returns a reasoned "hold", and only the trigger-free
  // findings — lock-in state and the long-term-gate countdown — surface. A
  // caller that wants a what-if must state the edge it is assuming.
  const edgeParam = request.nextUrl.searchParams.get('edge');
  const edge = edgeParam === null ? 0 : Number(edgeParam);
  const horizon = Number(request.nextUrl.searchParams.get('horizon') ?? '5');

  let ledger: Holding[] = [];
  try {
    const db = getAdminDb();
    const snap = await withFirestoreRetry(() => db.collection(COLLECTION).get());
    ledger = snap.docs.map((d) => d.data() as Holding);
  } catch {
    return NextResponse.json({ error: 'Could not read your holdings right now.' }, { status: 502 });
  }

  let navs: Record<string, number> = {};
  try {
    navs = navMap(await fetchNavSnapshot());
  } catch {
    // Valuation falls back to each holding's stored price; a scheme with
    // neither is skipped rather than valued at zero.
  }

  const asOf = new Date().toISOString().slice(0, 10);

  /**
   * §112A headroom consumed this financial year.
   *
   * Hardcoded to 0 because the ledger records no SALES yet — nothing has been
   * realised through this app. Stated as an assumption rather than presented
   * as fact: if the user sold elsewhere this FY, the exemption available is
   * smaller and every India LTCG figure below is understated.
   */
  const exemptionUsedThisFy = 0;

  const results = ledger.map((h) => {
    const value = currentValue(h, navs);
    const price = h.units.value > 0 && value !== null ? value / h.units.value : (h.lastPrice?.value ?? 0);

    const evaluation = evaluateExit({
      holding: h,
      kind: classify(h),
      isElss: isElss(h.schemeName),
      price,
      asOf,
      exemptionUsedThisFy,
      // Passed through so the SGB's exemption-at-maturity rule can fire; a
      // holding without it falls back to the cautious "secondary" reading.
      sgb: h.sgbInfo ?? undefined,
      expectedAnnualEdge: edge,
      remainingHorizonYears: horizon,
    });

    return {
      key: h.key,
      schemeName: h.schemeName,
      form: h.form,
      valueInr: value,
      ...evaluation,
    };
  });

  // Only these two are worth a user's attention; everything else is either
  // "hold" (correct, and stated) or "cannot evaluate" (a data gap, reported
  // separately so it reads as a missing statement rather than a verdict).
  const actionable = results.filter((r) => r.verdict === 'consider_exit' || r.verdict === 'wait_for_gate');

  return NextResponse.json({
    asOf,
    financialYear: financialYearOf(asOf),
    assumptions: {
      expectedAnnualEdge: edge,
      remainingHorizonYears: horizon,
      exemptionUsedThisFy,
      edgeSupplied: edgeParam !== null,
      note:
        (edgeParam === null
          ? 'No switching edge was supplied, so nothing is recommended for exit — only lock-in state and ' +
            'long-term-gate timing are reported. Pass ?edge= to explore a what-if. '
          : 'The switching edge is an ASSUMPTION you supplied, not a measurement. ') +
        'Realised gains this financial year are assumed to be nil because no sale has been recorded ' +
        'here — if you sold elsewhere, less §112A exemption remains and the India tax figures are understated.',
    },
    counts: {
      total: results.length,
      considerExit: results.filter((r) => r.verdict === 'consider_exit').length,
      waitForGate: results.filter((r) => r.verdict === 'wait_for_gate').length,
      hold: results.filter((r) => r.verdict === 'hold').length,
      locked: results.filter((r) => r.verdict === 'legally_locked' || r.verdict === 'economically_locked').length,
      cannotEvaluate: results.filter((r) => r.verdict === 'cannot_evaluate').length,
    },
    actionable,
    all: results,
  });
}
