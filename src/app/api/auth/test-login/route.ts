// src/app/api/auth/test-login/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// TEST-ONLY OTP bypass — lets Playwright specs that are NOT testing the
// login flow itself (permission/authorization/page-behavior specs) skip
// the real OTP round-trip and its persistent 3-attempt lockout, so a
// flaky/slow email send or an earlier test's deliberate lockout can't
// cascade-fail unrelated suites (see PROJECT_MEMORY.md §12 for the
// lockout gotcha this is designed around).
//
// SAFE BY CONSTRUCTION, fails closed on every axis:
//   1. Requires TEST_LOGIN_SECRET to be set at all — no default value,
//      ever. If it's unset (e.g. a real production/preview deployment
//      that never configured it), this route always 404s.
//   2. Refuses to run when NODE_ENV === 'production', regardless of
//      whether a secret happens to be set — belt-and-suspenders in case
//      a secret were ever accidentally set on a prod environment.
//   3. Requires the caller to present the correct secret via the
//      X-Test-Login-Secret header — not just "any request in non-prod."
//   4. Only ever logs in as a REAL Firestore authorised_users record
//      looked up by email — it does not fabricate an identity or accept
//      arbitrary role/permission claims from the caller. It exercises
//      the exact same effectivePermissions()/hasPersonalAccess() path
//      and sets the exact same session cookie shape as the real
//      verify-otp route, so tests using it still exercise real
//      permission logic — only the OTP challenge itself is skipped.
//
// This route must NEVER be reachable on the real deployed app — set
// TEST_LOGIN_SECRET only in .env.test (loaded by playwright.config.ts for
// the test runner AND by the dev server when running tests locally), and
// never in .env.local or Vercel's production/preview env vars.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { signSession } from '@/lib/sessionSignature';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { effectivePermissions, hasPersonalAccess, hasInvestmentsAccess } from '@/lib/permissions';

const SESSION_COOKIE = 'dutta_session';
const ADMIN_COOKIE   = 'dutta_admin_session';
const MAX_AGE        = 60 * 60 * 24 * 30;

export async function POST(request: NextRequest) {
  const configuredSecret = process.env.TEST_LOGIN_SECRET;
  const isProduction = (process.env.NODE_ENV as string) === 'production';

  // Fail closed: no secret configured, or a production environment —
  // this route doesn't exist as far as the caller can tell either way.
  if (!configuredSecret || isProduction) {
    return NextResponse.json({ error: 'Not found.' }, { status: 404 });
  }

  const presentedSecret = request.headers.get('x-test-login-secret');
  if (presentedSecret !== configuredSecret) {
    return NextResponse.json({ error: 'Not found.' }, { status: 404 });
  }

  try {
    const { email } = await request.json();
    const normalisedEmail = (email || '').trim().toLowerCase();
    if (!normalisedEmail) {
      return NextResponse.json({ error: 'Email is required.' }, { status: 400 });
    }

    const db = getAdminDb();
    const memberSnap = await db.collection('authorised_users').doc(normalisedEmail).get();
    if (!memberSnap.exists) {
      return NextResponse.json({ error: 'This email is not authorised.' }, { status: 403 });
    }
    const user = memberSnap.data() as { name: string; role: 'admin' | 'general'; email: string; permissions?: Record<string, any> };

    // Same permission resolution the real verify-otp route uses — a test
    // logged in this way exercises real, current permission data, not a
    // stubbed identity.
    const personalAccess = hasPersonalAccess(user.role, effectivePermissions(user.role, user.permissions));
    const investmentsAccess = hasInvestmentsAccess(user.role, effectivePermissions(user.role, user.permissions));

    const res = NextResponse.json({
      ok: true,
      user: { name: user.name, role: user.role, email: user.email, personalAccess, investmentsAccess },
    });

    const cookieOpts = {
      httpOnly: true,
      secure: isProduction,
      sameSite: 'lax' as const,
      path: '/',
      maxAge: MAX_AGE,
    };

    // Signed like every other issuer — a test bypass that minted an unsigned
    // cookie would keep the forgery path alive wherever it is enabled. The
    // triple fail-closed gating on this route (rule 21) is untouched.
    res.cookies.set(
      SESSION_COOKIE,
      await signSession({ role: user.role, name: user.name, email: user.email, loginAt: Date.now(), personalAccess, investmentsAccess }),
      cookieOpts,
    );
    res.cookies.delete(ADMIN_COOKIE);

    return res;
  } catch (err: any) {
    console.error('[test-login Error]', err);
    return NextResponse.json({ error: 'Something went wrong.' }, { status: 500 });
  }
}
