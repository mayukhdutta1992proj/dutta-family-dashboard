// src/app/api/travel/savings/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Lets any logged-in family member read the computed travel-pool figures —
// not the full Finance breakdown (income, needs/wants %), which stays
// admin-only. Returns:
//   monthlyPool       — 5% of the CURRENT month's savings only
//   autoPool          — 5% of savings summed across every month so far THIS
//                        YEAR (Jan through the current month)
//   additionalSavings — manually added extra contributions (bonuses, gifts,
//                        etc.) on top of the automatic calculation
//   totalPool         — autoPool + additionalSavings — the real, final pool
//                        that every other calculation on the Travel page
//                        (recommended mode, goal progress, milestones) is
//                        based on.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { isAuthenticatedRequest, isPersonalAccessRequest } from '@/lib/authGuard';

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  // Travel is restricted to Personal-access identities (admin or general
  // member) — this is the real enforcement layer; proxy.ts's cookie check
  // and the page-level client guard are both just fast-path UX on top of
  // this actual server-side check.
  if (!(await isPersonalAccessRequest(request))) {
    return NextResponse.json({ error: 'This page is restricted to Personal-access members.' }, { status: 403 });
  }
  try {
    const db = getAdminDb();
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();

    // Fetch every month's finance doc for the current year in one query,
    // then sum 5% of each month's savings from January through now.
    const docIds = Array.from({ length: currentMonth + 1 }, (_, m) => `${currentYear}_${m}`);
    const refs = docIds.map((id) => db.collection('finance').doc(id));
    const snaps = await db.getAll(...refs);

    let autoPool = 0;
    let monthlyPool = 0;

    snaps.forEach((snap, idx) => {
      const savings = snap.exists ? (snap.data()?.savingsSpent || 0) : 0;
      const contribution = savings * 0.05;
      autoPool += contribution;
      if (idx === currentMonth) monthlyPool = contribution;
    });

    // Manually-added extra savings (bonuses, gifts, etc.) for this year
    const budgetSnap = await db.collection('travel_budget').doc(String(currentYear)).get();
    const additionalSavings = budgetSnap.exists ? (budgetSnap.data()?.additionalSavings || 0) : 0;

    const totalPool = autoPool + additionalSavings;

    return NextResponse.json({ totalPool, autoPool, monthlyPool, additionalSavings });
  } catch (err: any) {
    console.error('[travel/savings GET Error]', err);
    return NextResponse.json({ error: 'Failed to load savings data.' }, { status: 500 });
  }
}
