// src/app/api/travel/plans/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Travel plan entries — any authenticated family member can read and add.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { isAuthenticatedRequest, isPersonalAccessRequest } from '@/lib/authGuard';

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  if (!(await isPersonalAccessRequest(request))) {
    return NextResponse.json({ error: 'This page is restricted to Personal-access members.' }, { status: 403 });
  }
  try {
    const db = getAdminDb();
    const snap = await db.collection('travel_plans').orderBy('createdAt', 'desc').get();
    const plans = snap.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        ...data,
        createdAt: data.createdAt?.toDate?.().toISOString() || null,
      };
    });
    return NextResponse.json({ plans });
  } catch (err: any) {
    console.error('[travel/plans GET Error]', err);
    return NextResponse.json({ error: 'Failed to load travel plans.' }, { status: 500 });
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
    const { destination, mode, budget, createdBy } = await request.json();

    if (!destination || !mode || typeof budget !== 'number') {
      return NextResponse.json({ error: 'Invalid travel plan data.' }, { status: 400 });
    }

    const db = getAdminDb();
    const ref = await db.collection('travel_plans').add({
      destination, mode, budget,
      createdBy: createdBy || 'Unknown',
      createdAt: new Date(),
    });

    return NextResponse.json({ ok: true, id: ref.id });
  } catch (err: any) {
    console.error('[travel/plans POST Error]', err);
    return NextResponse.json({ error: 'Failed to save travel plan.' }, { status: 500 });
  }
}
