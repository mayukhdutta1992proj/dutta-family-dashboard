// src/app/api/travel/utilised/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Shared, cumulative "travel already spent" tracker for the current year.
// Any family member can add to it (e.g. Laboni adds ₹100 after a trip), and
// the running TOTAL is visible to everyone — it's a shared pool, not a
// personal figure. Uses Firestore's atomic increment so two people adding
// at the same moment never overwrite each other's contribution.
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
  // Travel is restricted to Personal-access identities.
  if (!(await isPersonalAccessRequest(request))) {
    return NextResponse.json({ error: 'This page is restricted to Personal-access members.' }, { status: 403 });
  }
  try {
    const db = getAdminDb();
    const snap = await db.collection('travel_budget').doc(currentYearDocId()).get();
    const data = snap.exists ? snap.data() : null;
    return NextResponse.json({
      utilisedAmount: data?.utilisedAmount || 0,
      lastUpdatedBy: data?.lastUpdatedBy || null,
      lastUpdatedAt: data?.lastUpdatedAt?.toDate?.().toISOString() || null,
    });
  } catch (err: any) {
    console.error('[travel/utilised GET Error]', err);
    return NextResponse.json({ error: 'Failed to load travel spend.' }, { status: 500 });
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

    // Authoritative identity from the session cookie, not the client body.
    const sessionUser = await getSessionUser(request);
    const updatedBy = sessionUser?.name || 'Unknown';

    const db = getAdminDb();
    const ref = db.collection('travel_budget').doc(currentYearDocId());

    await ref.set(
      {
        utilisedAmount: FieldValue.increment(delta),
        lastUpdatedBy: updatedBy,
        lastUpdatedAt: new Date(),
      },
      { merge: true }
    );

    const updated = await ref.get();
    return NextResponse.json({
      ok: true,
      utilisedAmount: updated.data()?.utilisedAmount || 0,
      lastUpdatedBy: updatedBy,
    });
  } catch (err: any) {
    console.error('[travel/utilised POST Error]', err);
    return NextResponse.json({ error: 'Failed to save travel spend.' }, { status: 500 });
  }
}
