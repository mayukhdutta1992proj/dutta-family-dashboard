// src/app/api/investments/fixed-income/route.ts
// The fixed-income sleeve — FD, RD, PPF, EPF, gratuity.
//
// GET          — every movement, plus the derived balance
// POST {entry} — record one deposit or withdrawal
// DELETE ?id=  — remove one movement (a mistyped row), by id
//
// 🔒 Records only. A "withdrawal" here is a NOTE that money was withdrawn
// elsewhere — this route has no transfer or payment path. See CLAUDE.md
// rule 23.

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb, withFirestoreRetry } from '@/lib/firebaseAdmin';
import { FIXED_INCOME_COLLECTION, loadFixedIncomeEntries as loadEntries } from '@/lib/investments/investmentStore';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import {
  FIXED_INCOME_GROWTH_RATE,
  FixedIncomeEntry,
  FixedIncomeError,
  projectForward,
  summarise,
  validateEntry,
  withRunningBalance,
} from '@/lib/investments/fixedIncome';

async function guard(request: NextRequest) {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }
  return null;
}

export async function GET(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  // Same resilience rule as every other route in this feature: an unhandled
  // Firestore error returned a 500 with an EMPTY body the client could not
  // parse. See PROJECT_MEMORY §21/§24.
  let entries: FixedIncomeEntry[] = [];
  let error: string | null = null;
  try {
    entries = await loadEntries();
  } catch {
    error = 'Could not load the fixed-income record right now.';
  }

  const summary = summarise(entries);

  return NextResponse.json({
    // Running balances are computed server-side so the table's Balance column
    // and the headline can never diverge — see withRunningBalance().
    entries: withRunningBalance(entries),
    summary,
    growthRate: FIXED_INCOME_GROWTH_RATE,
    error,
  });
}

export async function POST(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Expected a JSON body.' }, { status: 400 });
  }

  let entries: FixedIncomeEntry[];
  try {
    entries = await loadEntries();
  } catch {
    return NextResponse.json(
      { error: 'Could not read the existing record, so nothing was saved.' },
      { status: 502 },
    );
  }

  // The balance is read fresh and passed in, so a withdrawal is checked
  // against what the sleeve actually holds rather than against a figure the
  // client sent — which the client could have computed from stale data.
  const balanceBefore = summarise(entries).balance;

  let validated;
  try {
    validated = validateEntry(body, balanceBefore);
  } catch (err) {
    if (err instanceof FixedIncomeError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }

  const entry: FixedIncomeEntry = {
    id: `fi_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    ...validated,
    createdAt: Date.now(),
  };

  try {
    const db = getAdminDb();
    await withFirestoreRetry(() => db.collection(FIXED_INCOME_COLLECTION).doc(entry.id).set(entry));
  } catch {
    return NextResponse.json({ error: 'Could not save that entry — please try again.' }, { status: 502 });
  }

  const after = summarise([...entries, entry]);
  return NextResponse.json({
    entry,
    summary: after,
    growthRate: FIXED_INCOME_GROWTH_RATE,
    projected15yr: projectForward(after.balance, 15),
  });
}

export async function DELETE(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  const id = request.nextUrl.searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'An entry id is required.' }, { status: 400 });

  try {
    const db = getAdminDb();
    await withFirestoreRetry(() => db.collection(FIXED_INCOME_COLLECTION).doc(id).delete());
  } catch {
    return NextResponse.json({ error: 'Could not remove that entry — please try again.' }, { status: 502 });
  }

  let entries: FixedIncomeEntry[] = [];
  try {
    entries = await loadEntries();
  } catch {
    // The delete succeeded; only the re-read failed. Report success and let
    // the client refetch rather than implying the removal did not happen.
    return NextResponse.json({ deleted: id, summary: null });
  }

  return NextResponse.json({ deleted: id, summary: summarise(entries) });
}
