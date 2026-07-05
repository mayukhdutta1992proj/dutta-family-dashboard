// src/app/api/auth/whoami/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// A tiny endpoint the frontend polls periodically to check "is my session
// still valid right now?" — this is what makes a per-member session
// duration change (or expiry) result in a clean redirect back to the login
// screen, instead of the app just silently failing API calls while still
// showing the dashboard.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/authGuard';

export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user) {
    return NextResponse.json({ valid: false }, { status: 401 });
  }
  return NextResponse.json({ valid: true, user });
}
