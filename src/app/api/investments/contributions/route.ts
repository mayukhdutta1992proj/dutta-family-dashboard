// src/app/api/investments/contributions/route.ts
//
// The contribution ledger: saving a month's plan, and reporting how overdue
// reconciliation is.
//
// 🔒 Records only. This writes to `investment_contributions` and NOTHING else —
// in particular it never touches `investment_holdings`. See contributions.ts for
// why, and CLAUDE.md rules 23, 39 and 42.

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb, withFirestoreRetry } from '@/lib/firebaseAdmin';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import { Holding, isValidHoldingKey } from '@/lib/investments/holdings';
import { upsertMonthlyContribution, loadHoldingsLedger } from '@/lib/investments/investmentStore';
import {
  ContributionRecord,
  ContributionRow,
  ContributionSleeve,
  ContributionSource,
  reconcileState,
  totalOf,
} from '@/lib/investments/contributions';

const COLLECTION = 'investment_contributions';

const SLEEVES: ContributionSleeve[] = ['india', 'us_etf', 'us_stock'];
const SOURCES: ContributionSource[] = ['suggested', 'user_set'];

async function guard(request: NextRequest): Promise<NextResponse | null> {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }
  return null;
}

/** `YYYY-MM`, checked rather than trusted — it becomes the document id. */
function isMonthKey(v: unknown): v is string {
  if (typeof v !== 'string' || v.length !== 7) return false;
  const [y, m] = v.split('-');
  if (!y || !m || y.length !== 4 || m.length !== 2) return false;
  const yn = Number(y);
  const mn = Number(m);
  return Number.isInteger(yn) && Number.isInteger(mn) && yn >= 2000 && yn <= 2200 && mn >= 1 && mn <= 12;
}

export async function GET(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  try {
    const db = getAdminDb();
    const snap = await withFirestoreRetry(() => db.collection(COLLECTION).get());
    const records = snap.docs.map((d) => d.data() as ContributionRecord);
    records.sort((a, b) => b.month.localeCompare(a.month));

    return NextResponse.json({
      records,
      reconcile: reconcileState(records, new Date()),
    });
  } catch {
    // 🔴 An error field on a 200, not a 5xx, and NEVER an empty list — rule 36.
    // "No contributions saved" and "could not read them" must not look alike:
    // the first invites a save, the second must not.
    return NextResponse.json({
      records: null,
      reconcile: null,
      error: 'Could not read your saved contributions just now. This is usually transient.',
    });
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

  const b = body as Record<string, unknown>;
  const month = b.month;
  if (!isMonthKey(month)) {
    return NextResponse.json({ error: 'month must be YYYY-MM.' }, { status: 400 });
  }

  const monthlyAmountInr = Number(b.monthlyAmountInr);
  if (!Number.isFinite(monthlyAmountInr) || monthlyAmountInr < 0) {
    return NextResponse.json({ error: 'monthlyAmountInr must be a non-negative number.' }, { status: 400 });
  }

  const rawRows = b.rows;
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    return NextResponse.json({ error: 'rows must be a non-empty array.' }, { status: 400 });
  }

  // Validate every row before writing anything. A partial save would leave a
  // month recorded as complete while missing rows the user believes are there.
  const rows: ContributionRow[] = [];
  for (const [i, raw] of rawRows.entries()) {
    const r = raw as Record<string, unknown>;
    const key = String(r.key ?? '').trim().toUpperCase();
    if (!isValidHoldingKey(key)) {
      return NextResponse.json({ error: `Row ${i + 1}: "${key}" is not a valid holding key.` }, { status: 400 });
    }
    const amountInr = Number(r.amountInr);
    if (!Number.isFinite(amountInr) || amountInr < 0) {
      return NextResponse.json({ error: `Row ${i + 1}: amountInr must be a non-negative number.` }, { status: 400 });
    }
    const sleeve = String(r.sleeve ?? '') as ContributionSleeve;
    if (!SLEEVES.includes(sleeve)) {
      return NextResponse.json({ error: `Row ${i + 1}: sleeve must be one of ${SLEEVES.join(', ')}.` }, { status: 400 });
    }
    const source = String(r.source ?? 'suggested') as ContributionSource;
    if (!SOURCES.includes(source)) {
      return NextResponse.json({ error: `Row ${i + 1}: source must be one of ${SOURCES.join(', ')}.` }, { status: 400 });
    }
    const schemeName = String(r.schemeName ?? '').trim();
    if (!schemeName) {
      return NextResponse.json({ error: `Row ${i + 1}: schemeName is required.` }, { status: 400 });
    }
    rows.push({ key, schemeName, sleeve, amountInr, source });
  }

  const allowExisting = b.allowExisting === true;

  try {
    const db = getAdminDb();

    // Baseline snapshot. Read BEFORE the write so every row records the cost
    // basis it was planned against — see ContributionRow.baselineCostBasisInr.
    const ledger = new Map((await loadHoldingsLedger()).map((h) => [h.key, h] as const));

    const ref = db.collection(COLLECTION).doc(month);

    // 🔴 READ AND WRITE IN ONE TRANSACTION. This was a plain read, then a
    // merge, then a set — so two saves landing together (two tabs, a retry, a
    // double-click that beat the 409) both read the same `prev`, and whichever
    // wrote second silently discarded the other's rows. The merge is a
    // read-modify-write on a document the user believes is cumulative, which is
    // exactly the shape that must not race.
    //
    // The 409 guard below is about INTENT ("you already saved this month");
    // this is about ATOMICITY. They are different problems and both are needed.
    let conflict: { savedAt: string; rowCount: number; totalInr: number } | null = null;
    type SaveOutcome = {
      record: ContributionRecord;
      changed: string[];
      addedKeys: string[];
      finalRows: ContributionRow[];
      replacedExisting: boolean;
    };
    let outcome: SaveOutcome | null = null;

    await db.runTransaction(async (tx) => {
      const existing = await tx.get(ref);
      const prev = existing.exists ? (existing.data() as ContributionRecord) : null;

    // 🔴 THE CONFIRMATION IS ENFORCED HERE, not only in the dialog. A month is
    // saved once; saving it again is a deliberate act, so the server refuses
    // until the caller says so explicitly. Leaving this to the client would
    // make a double-click, a retry or a stale tab enough to rewrite a month's
    // record silently.
      if (prev && !allowExisting) {
        conflict = { savedAt: prev.savedAt, rowCount: prev.rows.length, totalInr: totalOf(prev.rows) };
        return; // leaves the document untouched
      }

      // ── Merge, not replace ──────────────────────────────────────────────────
      // Only funds whose amount actually CHANGED are written; everything else
      // keeps its stored figure untouched. A fund present in the saved record but
      // absent from this submission is KEPT, not deleted — absence here means the
      // engine no longer suggests it, which is not evidence the user withdrew a
      // contribution they already recorded. Same rule as the ledger's
      // "absence is not disposal".
      const merged = new Map<string, ContributionRow>();
      for (const r of prev?.rows ?? []) merged.set(r.key, r);

      const changed: string[] = [];
      const addedKeys: string[] = [];
      for (const r of rows) {
        const before = merged.get(r.key);
        const h = ledger.get(r.key);
        const baseline = {
          baselineCostBasisInr: h?.costBasis?.value ?? null,
          baselineUnits: h?.units?.value ?? null,
        };
        if (!before) {
          addedKeys.push(r.key);
          merged.set(r.key, { ...r, ...baseline, previousAmountInr: null });
        } else if (before.amountInr !== r.amountInr || before.source !== r.source) {
          changed.push(r.key);
          // Capture the superseded figure NOW — the merge is about to overwrite
          // it, and nothing else retains it.
          //
          // The BASELINE is deliberately NOT refreshed on a re-save: it must stay
          // the cost basis this month was originally planned against, or a
          // re-save after the money landed would move the goalposts and the
          // contribution would reconcile against itself.
          merged.set(r.key, {
            ...r,
            previousAmountInr: before.amountInr,
            baselineCostBasisInr: before.baselineCostBasisInr ?? baseline.baselineCostBasisInr,
            baselineUnits: before.baselineUnits ?? baseline.baselineUnits,
            // 🔴 CARRY THE CONFIRMED AMOUNT FORWARD. `...r` is the incoming row and
            // does not have it, so spreading alone would erase what an earlier
            // reconciliation proved — and the next reconcile would go looking for
            // money that is already sitting in the cost basis.
            reconciledAmountInr: before.reconciledAmountInr ?? null,
          });
        }
      }

      // A row this save did not touch carries no delta. Without clearing it, last
      // save's arrow would linger and be read as a change that just happened.
      const touched = new Set([...changed, ...addedKeys]);
      for (const [k, v] of merged) {
        if (!touched.has(k) && v.previousAmountInr != null) {
          merged.set(k, { ...v, previousAmountInr: null });
        }
      }

      const finalRows = [...merged.values()];

      const record: ContributionRecord = {
        month,
        // 🔴 THE ORIGINAL `savedAt` SURVIVES A RE-SAVE. The reconciliation clock
        // is anchored to it, so refreshing this month's figures must not restart
        // a countdown running since the month was first recorded — otherwise the
        // warning could be deferred indefinitely just by re-saving.
        savedAt: prev?.savedAt ?? new Date().toISOString(),
        monthlyAmountInr: Math.round(monthlyAmountInr),
        rows: finalRows,
        // Only a save that actually changed something is a new revision; a no-op
        // re-save must not make the record look edited.
        revision: (prev?.revision ?? 0) + (prev && changed.length + addedKeys.length === 0 ? 0 : 1),
        // Any change makes the month unverified again: the figures it was checked
        // against no longer describe what is stored.
        reconciliation: changed.length > 0 || addedKeys.length > 0 ? 'unreconciled' : (prev?.reconciliation ?? 'unreconciled'),
        reconciledAt: changed.length > 0 || addedKeys.length > 0 ? null : (prev?.reconciledAt ?? null),
        reconciledSource: changed.length > 0 || addedKeys.length > 0 ? null : (prev?.reconciledSource ?? null),
      };

      tx.set(ref, record);
      outcome = { record, changed, addedKeys, finalRows, replacedExisting: prev !== null };
    });

    // The transaction left the document untouched because this month already
    // exists and the caller did not confirm.
    if (conflict) {
      const c = conflict as { savedAt: string; rowCount: number; totalInr: number };
      return NextResponse.json(
        {
          error: 'already_saved',
          month,
          savedAt: c.savedAt,
          rowCount: c.rowCount,
          totalInr: c.totalInr,
          message: `${month} is already saved. Re-saving updates only the funds whose amounts have changed.`,
        },
        { status: 409 },
      );
    }
    if (!outcome) {
      return NextResponse.json({ error: 'Could not save this month right now. Nothing was written.' }, { status: 502 });
    }
    // Assigned inside the transaction callback, which TypeScript's control-flow
    // analysis cannot see through — the guard above is the real check.
    const { record, changed, addedKeys, finalRows, replacedExisting } = outcome as SaveOutcome;

    // 🔴 SAVING A PLAN ALSO RECORDS THE MONTH. The Goals page used to require a
    // second "Record this month" press for the SAME figure, and a user who
    // saved but forgot would watch their FIRE date drift as though they had
    // invested nothing. One action, both records.
    //
    // Failure here does NOT fail the save — the plan is already written and
    // reporting it as failed would be worse — but it is returned, never
    // swallowed, so the client can say the horizon was not updated.
    let monthlyRecorded = true;
    let monthlyError: string | null = null;
    try {
      const [y, m] = month.split('-').map(Number);
      await upsertMonthlyContribution({
        year: y,
        // Stored 0-indexed, matching the rest of the app's month convention.
        month: m - 1,
        actualAmount: Math.round(monthlyAmountInr),
        assumedReturnRate: 0.11,
      });
    } catch {
      monthlyRecorded = false;
      monthlyError = 'Saved, but the FIRE horizon could not be updated for this month. Reopen Goals to retry.';
    }

    const snap = await withFirestoreRetry(() => db.collection(COLLECTION).get());
    const all = snap.docs.map((d) => d.data() as ContributionRecord);

    return NextResponse.json({
      saved: record,
      totalInr: totalOf(finalRows),
      replacedExisting,
      // Reported so the user is told what actually changed rather than a bare
      // "saved" — on a merge, "saved 10 rows" would overstate what happened.
      changedCount: changed.length,
      addedCount: addedKeys.length,
      unchangedCount: finalRows.length - changed.length - addedKeys.length,
      monthlyRecorded,
      monthlyError,
      reconcile: reconcileState(all, new Date()),
    });
  } catch {
    return NextResponse.json({ error: 'Could not save this month right now. Nothing was written.' }, { status: 502 });
  }
}
