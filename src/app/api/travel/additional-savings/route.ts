// src/app/api/travel/additional-savings/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Lets any family member manually top up the shared travel pool (e.g. a
// bonus, a gift, or extra cash set aside) on top of the automatic 5%
// savings calculation. Stored in the same travel_budget/{year} doc as the
// utilised-spend tracker, using its own atomically-incremented field.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { isAuthenticatedRequest, getSessionUser, isPersonalAccessRequest } from '@/lib/authGuard';

function currentYearDocId() {
  return String(new Date().getFullYear());
}

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  if (!(await isPersonalAccessRequest(request))) {
    return NextResponse.json({ error: 'This page is restricted to Personal-access members.' }, { status: 403 });
  }
  try {
    const db = getAdminDb();
    const snap = await db.collection('travel_budget').doc(currentYearDocId()).get();
    const data = snap.exists ? snap.data() : null;
    return NextResponse.json({
      additionalSavings: data?.additionalSavings || 0,
      lastUpdatedBy: data?.additionalSavingsUpdatedBy || null,
    });
  } catch (err: any) {
    console.error('[travel/additional-savings GET Error]', err);
    return NextResponse.json({ error: 'Failed to load additional savings.' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  if (!(await isPersonalAccessRequest(request))) {
    return NextResponse.json({ error: 'This page is restricted to Personal-access members.' }, { status: 403 });
  }
  try {
    const { amount } = await request.json();
    const delta = Number(amount);

    if (!Number.isFinite(delta) || delta <= 0) {
      return NextResponse.json({ error: 'Please enter a valid positive amount.' }, { status: 400 });
    }

    const sessionUser = await getSessionUser(request);
    const updatedBy = sessionUser?.name || 'Unknown';

    const db = getAdminDb();
    const ref = db.collection('travel_budget').doc(currentYearDocId());

    await ref.set(
      {
        additionalSavings: FieldValue.increment(delta),
        additionalSavingsUpdatedBy: updatedBy,
        additionalSavingsUpdatedAt: new Date(),
      },
      { merge: true }
    );

    const updated = await ref.get();
    return NextResponse.json({
      ok: true,
      additionalSavings: updated.data()?.additionalSavings || 0,
      lastUpdatedBy: updatedBy,
    });
  } catch (err: any) {
    console.error('[travel/additional-savings POST Error]', err);
    return NextResponse.json({ error: 'Failed to save additional savings.' }, { status: 500 });
  }
}
