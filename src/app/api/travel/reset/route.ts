// src/app/api/travel/reset/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Hard-resets the current year's travel tracking (both the manually-added
// "spent" total and "additional savings" total) back to ₹0.
//
// Restricted specifically to the hardcoded Admin/Admin fallback login —
// NOT just anyone with an admin role. Even Mayukh's own OTP-based admin
// account cannot trigger this; only the shared "Admin" system account can,
// by design, since this is a destructive, rarely-needed action.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { getSessionUser } from '@/lib/authGuard';

function currentYearDocId() {
  return String(new Date().getFullYear());
}

function isSystemAdmin(request: NextRequest): boolean {
  const sessionUser = getSessionUser(request);
  return sessionUser?.role === 'admin' && sessionUser?.name === 'Admin';
}

export async function POST(request: NextRequest) {
  if (!isSystemAdmin(request)) {
    return NextResponse.json(
      { error: 'Only the system Admin account can perform a hard reset.' },
      { status: 403 }
    );
  }
  try {
    const db = getAdminDb();
    const ref = db.collection('travel_budget').doc(currentYearDocId());

    await ref.set(
      {
        utilisedAmount: 0,
        additionalSavings: 0,
        lastUpdatedBy: 'Admin (hard reset)',
        lastUpdatedAt: new Date(),
        additionalSavingsUpdatedBy: 'Admin (hard reset)',
        additionalSavingsUpdatedAt: new Date(),
      },
      { merge: true }
    );

    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[travel/reset Error]', err);
    return NextResponse.json({ error: 'Failed to reset travel amounts.' }, { status: 500 });
  }
}
