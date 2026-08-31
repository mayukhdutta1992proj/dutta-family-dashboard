// src/app/api/auth/whoami/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// A tiny endpoint the frontend polls periodically to check "is my session
// still valid right now?" — this is what makes a per-member session
// duration change (or expiry) result in a clean redirect back to the login
// screen, instead of the app just silently failing API calls while still
// showing the dashboard.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser, getRequestPermissions, isPersonalAccessRequest, isInvestmentsAccessRequest } from '@/lib/authGuard';

export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user) {
    return NextResponse.json({ valid: false }, { status: 401 });
  }
  const permissions = await getRequestPermissions(request);
  // Included alongside the user object (not just in `permissions`) so the
  // client can persist it onto SessionUser in localStorage — see
  // AuthContext.tsx's SessionUser.personalAccess doc comment for why this
  // needs to survive an offline cold launch the same way `role` does.
  const personalAccess = await isPersonalAccessRequest(request);
  const investmentsAccess = await isInvestmentsAccessRequest(request);
  return NextResponse.json({ valid: true, user: { ...user, personalAccess, investmentsAccess }, permissions });
}
