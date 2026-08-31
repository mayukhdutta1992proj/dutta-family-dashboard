// src/app/api/investments/outlook/route.ts
// The market outlook: live valuation signals, scored against each market's
// own long-run behaviour. Feeds the Investment Horizon page's signal panel.
//
// 🔒 Public market data only — no credentials, no broker calls, no
// transaction path. See CLAUDE.md rule 23.

import { NextRequest, NextResponse } from 'next/server';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import { fetchMarketSnapshot, isFailure } from '@/lib/investments/marketData';
import { buildOutlook } from '@/lib/investments/tiltEngine';
import { SOURCES, ValueKind } from '@/lib/investments/provenance';

/** Market data moves slowly relative to page views; re-fetching on every
 *  load would hammer sources that are scrapes, not APIs. */
export const revalidate = 900; // 15 minutes

export async function GET(request: NextRequest) {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }

  let snap;
  try {
    snap = await fetchMarketSnapshot();
  } catch {
    return NextResponse.json(
      { error: 'Could not reach the market data sources right now.' },
      { status: 502 },
    );
  }

  // Unwrap each metric, keeping provenance so the UI can show WHERE each
  // number came from and whether it was a fallback. A failed metric becomes
  // null and is reported — never silently defaulted to a plausible number.
  const nifty = isFailure(snap.nseSegments) ? null : snap.nseSegments.value;
  const outlook = buildOutlook({
    sp500Pe: isFailure(snap.sp500Pe) ? null : snap.sp500Pe.value,
    nifty50Pe: nifty?.['NIFTY 50']?.pe ?? null,
    sp500Cape: isFailure(snap.sp500Cape) ? null : snap.sp500Cape.value,
    us10y: isFailure(snap.us10y) ? null : snap.us10y.value,
    india10y: isFailure(snap.india10y) ? null : snap.india10y.value,
    inrReer: isFailure(snap.inrReer) ? null : snap.inrReer.value,
    segments: nifty,
  });

  const sourceOf = (m: (typeof snap)[keyof typeof snap]) =>
    typeof m === 'string' || isFailure(m as never)
      ? null
      : {
          source: (m as { source: string }).source,
          provenance: (m as { provenance: string }).provenance,
          asOf: (m as { asOf: string | null }).asOf,
        };

  // Typed provenance per displayed figure — the user's standing rule is that
  // a financial statement must never present a guess as an observation. See
  // src/lib/investments/provenance.ts for the full rationale.
  const kinds: Record<string, ValueKind> = {
    nifty50Pe: 'actual',
    sp500Pe: 'actual',
    sp500Cape: 'actual',
    us10y: 'actual',
    india10y: 'actual',
    inrReer: 'actual',
    relativeGap: 'derived',
    segments: 'derived',
    erp: 'derived',
    depreciation: 'forecast',
  };

  return NextResponse.json({
    outlook,
    kinds,
    refreshPolicy: SOURCES,
    sources: {
      nseSegments: sourceOf(snap.nseSegments),
      sp500Pe: sourceOf(snap.sp500Pe),
      sp500Cape: sourceOf(snap.sp500Cape),
      us10y: sourceOf(snap.us10y),
      india10y: sourceOf(snap.india10y),
      inrReer: sourceOf(snap.inrReer),
    },
    /** Every source that failed, with why — surfaced, never hidden. */
    failures: Object.entries(snap)
      .filter(([k, v]) => k !== 'fetchedAt' && isFailure(v as never))
      .map(([k, v]) => ({ metric: k, attempts: (v as { attempts: unknown }).attempts })),
    fetchedAt: snap.fetchedAt,
  });
}
