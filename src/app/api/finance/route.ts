// src/app/api/finance/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Admin-only Finance data, stored PER MONTH (finance/{year}_{month}) so
// history is retained across months — needed for the Travel page's
// year-to-date "Total pool" calculation, which sums every month so far.
//
// Backward-compat: if no per-month record exists yet but an old single
// "current_month" doc does (from before this change), it's copied forward
// automatically on first read for the current month so no data is lost.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { isAdminRequest, isPersonalAccessRequest } from '@/lib/authGuard';

function monthDocId(year: number, month: number) {
  return `${year}_${month}`;
}

export async function GET(request: NextRequest) {
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  // Finance is further restricted to Personal-access admins specifically —
  // a Non-Personal admin has every other admin privilege, but not this.
  if (!(await isPersonalAccessRequest(request))) {
    return NextResponse.json({ error: 'This page is restricted to Personal-access members.' }, { status: 403 });
  }
  try {
    const now = new Date();
    const year  = parseInt(request.nextUrl.searchParams.get('year')  || String(now.getFullYear()), 10);
    const month = parseInt(request.nextUrl.searchParams.get('month') || String(now.getMonth()), 10);

    const db = getAdminDb();
    const docId = monthDocId(year, month);
    let snap = await db.collection('finance').doc(docId).get();

    // One-time migration: bring forward the old single "current_month" doc
    // if this is the current month and no per-month record exists yet.
    if (!snap.exists && year === now.getFullYear() && month === now.getMonth()) {
      const legacy = await db.collection('finance').doc('current_month').get();
      if (legacy.exists) {
        await db.collection('finance').doc(docId).set({ ...legacy.data(), migratedFrom: 'current_month' });
        snap = await db.collection('finance').doc(docId).get();
      }
    }

    return NextResponse.json({ data: snap.exists ? snap.data() : null });
  } catch (err: any) {
    console.error('[finance GET Error]', err);
    return NextResponse.json({ error: 'Failed to load finance data.' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  if (!(await isPersonalAccessRequest(request))) {
    return NextResponse.json({ error: 'This page is restricted to Personal-access members.' }, { status: 403 });
  }
  try {
    const body = await request.json();
    const { monthlyIncome, needsSpent, wantsSpent, savingsSpent, month, year } = body;

    if (typeof monthlyIncome !== 'number' || typeof needsSpent !== 'number' ||
        typeof wantsSpent !== 'number' || typeof savingsSpent !== 'number') {
      return NextResponse.json({ error: 'Invalid finance data.' }, { status: 400 });
    }

    const now = new Date();
    const y = typeof year === 'number' ? year : now.getFullYear();
    const m = typeof month === 'number' ? month : now.getMonth();

    const db = getAdminDb();
    await db.collection('finance').doc(monthDocId(y, m)).set({
      monthlyIncome, needsSpent, wantsSpent, savingsSpent,
      year: y, month: m,
      updatedAt: new Date(),
    });

    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[finance POST Error]', err);
    return NextResponse.json({ error: 'Failed to save finance data.' }, { status: 500 });
  }
}
