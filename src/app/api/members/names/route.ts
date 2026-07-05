// src/app/api/members/names/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Returns just the family member NAMES (not emails/roles) for use in
// dropdowns like "Related To" on the Family page. Unlike /api/admin/members
// (which returns full details and is admin-only), this is accessible to
// ANY authenticated member — every family member needs this dropdown to
// upload documents, not just the admin.
//
// This is the fix for member names being hardcoded: whenever Admin adds or
// removes a member via the Members page, this endpoint immediately reflects
// it — no code changes or redeploy needed, since the Family page fetches
// this fresh every time it loads.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { isAuthenticatedRequest } from '@/lib/authGuard';

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  try {
    const db = getAdminDb();
    const snap = await db.collection('authorised_users').orderBy('addedAt', 'asc').get();
    const names = snap.docs.map((doc) => doc.data().name as string);
    return NextResponse.json({ names });
  } catch (err: any) {
    console.error('[members/names GET Error]', err);
    return NextResponse.json({ error: 'Failed to load member names.' }, { status: 500 });
  }
}
