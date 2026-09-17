// src/app/api/auth/verify-otp/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Verifies a submitted OTP code against Firestore. On success, sets the
// session cookies directly (same cookies the middleware checks) so the
// client can hard-redirect straight to /controller.
//
// Lockout: 3 wrong attempts → locked. This is now PERSISTENT — it does
// NOT auto-expire on a timer — and only clears when an admin unlocks the
// member from the Access Control page (any admin-role member can do
// this). Enforced server-side either way, so it can't be bypassed by
// clearing localStorage or requesting a fresh code.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { signSession } from '@/lib/sessionSignature';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { effectivePermissions, hasPersonalAccess, hasInvestmentsAccess } from '@/lib/permissions';

const SESSION_COOKIE = 'dutta_session';
const ADMIN_COOKIE   = 'dutta_admin_session';
const MAX_AGE        = 60 * 60 * 24 * 30; // 30-day ceiling — actual per-member expiry is enforced server-side (see authGuard.ts), this is just how long the browser keeps the cookie around at most
const MAX_ATTEMPTS   = 3;

export async function POST(request: NextRequest) {
  try {
    const { email, code } = await request.json();
    const normalisedEmail = (email || '').trim().toLowerCase();
    const submittedCode   = (code || '').trim();

    if (!normalisedEmail || !submittedCode) {
      return NextResponse.json({ error: 'Email and code are required.' }, { status: 400 });
    }

    const db = getAdminDb();
    const otpRef = db.collection('otp_codes').doc(normalisedEmail);
    const snap = await otpRef.get();

    if (!snap.exists) {
      return NextResponse.json({ error: 'No code found. Please request a new one.' }, { status: 400 });
    }

    const data = snap.data()!;

    // Check lockout — persistent, no auto-expiry. Only an admin unlock clears this.
    if (data.locked) {
      return NextResponse.json(
        { error: 'This account is locked due to too many incorrect codes. Please contact your family admin to unlock it.', locked: true },
        { status: 423 }
      );
    }

    // Check expiry
    if (Date.now() > data.expiresAt) {
      await otpRef.delete();
      return NextResponse.json({ error: 'Code expired. Please request a new one.' }, { status: 400 });
    }

    // Check code
    if (data.code !== submittedCode) {
      const attempts = (data.attempts || 0) + 1;

      if (attempts >= MAX_ATTEMPTS) {
        await otpRef.update({ attempts, locked: true });
        return NextResponse.json(
          { error: 'Too many incorrect attempts. This account is now locked — please contact your family admin to unlock it.', locked: true },
          { status: 423 }
        );
      }

      await otpRef.update({ attempts });
      return NextResponse.json(
        { error: `Incorrect code. ${MAX_ATTEMPTS - attempts} attempt(s) remaining.` },
        { status: 400 }
      );
    }

    // ✅ Code correct — look up user, set cookies, clean up
    const memberSnap = await db.collection('authorised_users').doc(normalisedEmail).get();
    if (!memberSnap.exists) {
      return NextResponse.json({ error: 'This email is not authorised.' }, { status: 403 });
    }
    const user = memberSnap.data() as { name: string; role: 'admin' | 'general'; email: string; permissions?: Record<string, any> };

    await otpRef.delete();

    // Computed once at login time, for proxy.ts's fast edge-level redirect
    // on /finance and /travel (Personal-access-only pages). This is a UX
    // fast-path only — it goes stale between logins like `role` already
    // does; the real, live-refreshed enforcement stays in
    // getRequestPermissions()/isPersonalAccessRequest() via authGuard.ts.
    const personalAccess = hasPersonalAccess(user.role, effectivePermissions(user.role, user.permissions));
    const investmentsAccess = hasInvestmentsAccess(user.role, effectivePermissions(user.role, user.permissions));

    const res = NextResponse.json({
      ok: true,
      user: { name: user.name, role: user.role, email: user.email, personalAccess, investmentsAccess },
    });

    const cookieOpts = {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax' as const,
      path: '/',
      maxAge: MAX_AGE,
    };

    // 🔴 NO `sentinel` CLAIM HERE, EVER — an admin MEMBER is not the System
    // Admin. Granting them the old boolean cookie is what let one escalate to
    // full sentinel simply by deleting their session cookie, since the guard
    // then read the absence of an email as proof of the sentinel.
    res.cookies.set(
      SESSION_COOKIE,
      await signSession({ role: user.role, name: user.name, email: user.email, loginAt: Date.now(), personalAccess, investmentsAccess }),
      cookieOpts,
    );
    res.cookies.delete(ADMIN_COOKIE);

    return res;
  } catch (err: any) {
    console.error('[verify-otp Error]', err);
    return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}
