// src/app/api/investments/contributions/reconcile/route.ts
//
// GET  ?month=YYYY-MM  — preview planned vs actual. Writes nothing.
// POST { month }       — same comparison, then marks the month reconciled.
//
// The comparison is against the LEDGER's current cost basis, which is populated
// by the INDmoney import. No CAS is involved: reconciliation needs cost basis,
// not acquisition dates (see reconcileContribution.ts).
//
// 🔒 Records only. No order, transfer or payment path (rule 23).

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb, withFirestoreRetry } from '@/lib/firebaseAdmin';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import { Holding } from '@/lib/investments/holdings';
import { ContributionRecord, reconcileContribution } from '@/lib/investments/contributions';

const COLLECTION = 'investment_contributions';

async function guard(request: NextRequest): Promise<NextResponse | null> {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }
  return null;
}

/** Loads the month's record and the ledger's current cost basis per key. */
async function load(month: string) {
  const db = getAdminDb();
  const [recSnap, ledgerSnap] = await Promise.all([
    withFirestoreRetry(() => db.collection(COLLECTION).doc(month).get()),
    withFirestoreRetry(() => db.collection('investment_holdings').get()),
  ]);
  const record = recSnap.exists ? (recSnap.data() as ContributionRecord) : null;
  const currentCostBasis = new Map<string, number | null>(
    ledgerSnap.docs.map((d) => {
      const h = d.data() as Holding;
      return [h.key, h.costBasis?.value ?? null] as const;
    }),
  );
  const currentUnits = new Map<string, number | null>(
    ledgerSnap.docs.map((d) => {
      const h = d.data() as Holding;
      return [h.key, h.units?.value ?? null] as const;
    }),
  );
  return { db, record, currentCostBasis, currentUnits };
}

export async function GET(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  const month = request.nextUrl.searchParams.get('month');
  if (!month) return NextResponse.json({ error: 'month is required.' }, { status: 400 });

  try {
    const { record, currentCostBasis } = await load(month);
    if (!record) {
      return NextResponse.json({ error: `Nothing is saved for ${month}.` }, { status: 404 });
    }
    return NextResponse.json({
      result: reconcileContribution({ record, currentCostBasis, now: new Date() }),
      alreadyReconciled: record.reconciliation === 'reconciled',
    });
  } catch {
    return NextResponse.json(
      { error: 'Could not read your holdings or contributions just now. Nothing was changed.' },
      { status: 502 },
    );
  }
}

export async function POST(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }
  const month = (body as { month?: unknown }).month;
  if (typeof month !== 'string' || !month) {
    return NextResponse.json({ error: 'month is required.' }, { status: 400 });
  }

  try {
    const { db, record, currentCostBasis, currentUnits } = await load(month);
    if (!record) {
      return NextResponse.json({ error: `Nothing is saved for ${month}.` }, { status: 404 });
    }

    const result = reconcileContribution({ record, currentCostBasis, now: new Date() });

    // 🔴 REFUSE TO MARK A MONTH VERIFIED WHEN PART OF IT COULD NOT BE CHECKED.
    // Rows that show no movement, a suspected redemption, or no cost basis at
    // all are not evidence the money went in — stamping the month reconciled
    // would convert "not checked" into "confirmed", which is the precise
    // failure this whole feature exists to prevent.
    if (!result.canMarkReconciled) {
      return NextResponse.json(
        {
          result,
          reconciled: false,
          error: 'not_verifiable',
          message:
            `${result.counts.no_movement + result.counts.redemption_suspected + result.counts.cannot_check} of ` +
            `${result.rows.length} funds could not be verified, so ${month} was left unreconciled. ` +
            (result.tooEarly
              ? 'It may simply be too early — purchases take a few days to appear.'
              : 'Import from INDmoney and try again, or check those funds by hand.'),
        },
        { status: 409 },
      );
    }

    // 🔴 RE-BASE ON SUCCESS. The confirmed money now sits inside each holding's
    // cost basis, so the next reconciliation must measure from HERE. Leaving the
    // old baseline would make a later top-up compare against a figure that
    // already contains this month's money, and report a large phantom "over".
    // Recording `reconciledAmountInr` is the other half: only the delta above it
    // is outstanding next time.
    //
    // 🔴 ONLY RE-BASE A ROW THAT HAD SOMETHING OUTSTANDING. Reconciling is
    // repeatable, and re-basing unconditionally meant a second run moved every
    // baseline to today's cost basis — including rows with nothing left to
    // confirm. Money that landed between the two runs was then absorbed into
    // the baseline without ever being attributed, and a later top-up measured
    // from the inflated figure and reported `no_movement` for a contribution
    // that had genuinely gone in.
    //
    //   plan 10,000, basis 100,000 -> lands (110,000) -> reconcile: matched
    //   another 5,000 lands (115,000) -> reconcile AGAIN: nothing outstanding,
    //   but the baseline moved to 115,000 -> raise the plan to 15,000 and the
    //   real 5,000 is invisible.
    //
    // A row with nothing outstanding keeps its baseline, because there is
    // nothing to confirm and therefore nothing to measure from anew.
    const outstandingByKey = new Map(result.rows.map((r) => [r.key, r.plannedInr]));
    const rebasedRows = record.rows.map((r) => {
      const hadOutstanding = (outstandingByKey.get(r.key) ?? 0) > 0;
      if (!hadOutstanding) return { ...r, previousAmountInr: null };
      return {
        ...r,
        reconciledAmountInr: r.amountInr,
        baselineCostBasisInr: currentCostBasis.get(r.key) ?? r.baselineCostBasisInr ?? null,
        baselineUnits: currentUnits.get(r.key) ?? r.baselineUnits ?? null,
        // The from-to arrow describes the last EDIT, and this is not one.
        previousAmountInr: null,
      };
    });

    const updated: ContributionRecord = {
      ...record,
      rows: rebasedRows,
      reconciliation: 'reconciled',
      reconciledAt: new Date().toISOString(),
      // Name the evidence, not just the act — a later reader needs to know what
      // settled this, and "INDmoney cost basis" is a weaker claim than a CAS.
      reconciledSource: 'INDmoney cost basis',
    };
    await withFirestoreRetry(() => db.collection(COLLECTION).doc(month).set(updated));

    return NextResponse.json({ result, reconciled: true, record: updated });
  } catch {
    return NextResponse.json(
      { error: 'Could not complete reconciliation. Nothing was changed.' },
      { status: 502 },
    );
  }
}
