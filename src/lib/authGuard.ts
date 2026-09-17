// src/lib/authGuard.ts
// ─────────────────────────────────────────────────────────────────────────────
// Server-side auth helpers for API routes. Next.js middleware does NOT run on
// /api/* routes (see middleware.ts matcher), so every API route that touches
// sensitive data or actions must check the session cookie itself.
//
// REVOCATION: removing a member on the Members page takes effect within a
// few minutes (not the full session length) — see getVerifiedMember's cache.
//
// PER-MEMBER SESSION DURATION: the hardcoded System Admin can set a custom
// session length per member (authorised_users/{email}.sessionDurationHours).
// The cookie itself carries a generous 30-day browser-side ceiling
// (see verify-otp route) — the REAL expiry is computed here as
// loginAt + sessionDurationHours, so changing a member's configured
// duration takes effect on their very next request (subject to the same
// short revocation cache), without needing to touch the browser's cookie
// at all.
//
// The hardcoded System Admin session itself (no email, or the
// 'admin@local' sentinel) is exempt from all of this — it was never in
// Firestore to begin with, and must keep working even if Firestore/Firebase
// is down. Its own session length stays fixed via the cookie's Max-Age.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest } from 'next/server';
import { verifySession } from '@/lib/sessionSignature';
import { getAdminDb } from './firebaseAdmin';

const REVOCATION_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_SESSION_HOURS = 24;

interface CachedMember { role: string; name: string; sessionDurationHours: number; forceLogoutAfter: number | null; checkedAt: number }
const revocationCache = new Map<string, CachedMember>();

interface SessionCookiePayload {
  role: string;
  name: string;
  email?: string;   // present for OTP-based member sessions; absent for hardcoded Admin
  loginAt?: number; // ms timestamp — used to compute per-member session expiry
  /** Signed System Admin marker — set only by admin-login (rule 4). */
  sentinel?: true;
}

/**
 * 🔴 VERIFIED, NOT PARSED. This used to `JSON.parse` the cookie and trust it,
 * so `dutta_session={"name":"Admin","role":"admin"}` typed into any browser
 * granted full System Admin. The signature is now checked first and an
 * unsigned or tampered cookie resolves to null. See sessionSignature.ts.
 */
async function parseSessionCookie(request: NextRequest): Promise<SessionCookiePayload | null> {
  const claims = await verifySession(request.cookies.get('dutta_session')?.value);
  return claims ? (claims as SessionCookiePayload) : null;
}

/**
 * Re-verifies an email-based session against Firestore, using a short
 * in-memory cache so most requests never touch the database. Returns null
 * if the member no longer exists (removed) — this is what makes both
 * removal AND a session-duration change take effect quickly instead of
 * waiting for the cookie to expire naturally.
 */
async function getVerifiedMember(email: string): Promise<{ role: string; name: string; sessionDurationHours: number; forceLogoutAfter: number | null } | null> {
  const cached = revocationCache.get(email);
  if (cached && Date.now() - cached.checkedAt < REVOCATION_CACHE_TTL_MS) {
    return cached;
  }

  try {
    const db = getAdminDb();
    const snap = await db.collection('authorised_users').doc(email).get();
    if (!snap.exists) {
      revocationCache.delete(email);
      return null; // removed — no longer authorised
    }
    const data = snap.data()!;
    const result = {
      role: data.role as string,
      name: data.name as string,
      sessionDurationHours: typeof data.sessionDurationHours === 'number' ? data.sessionDurationHours : DEFAULT_SESSION_HOURS,
      forceLogoutAfter: typeof data.forceLogoutAfter === 'number' ? data.forceLogoutAfter : null,
    };
    revocationCache.set(email, { ...result, checkedAt: Date.now() });
    return result;
  } catch (err) {
    // If Firestore is briefly unreachable, fail open using the cookie's
    // last-known values rather than locking everyone out.
    console.warn('[authGuard] Firestore check failed, trusting cached value', err);
    return cached || null;
  }
}

/**
 * Returns the effective permissions for the current request's member,
 * for server-side enforcement in API routes. Admins (including the
 * hardcoded System Admin) always get full permissions. Reads the member's
 * stored permissions from Firestore, falling back to sensible defaults.
 */
export async function getRequestPermissions(request: NextRequest): Promise<import('./permissions').MemberPermissions | null> {
  const { effectivePermissions } = await import('./permissions');
  const identity = await resolveIdentity(request);
  if (!identity) return null;

  // The hardcoded System Admin sentinel has no Firestore record at all —
  // genuinely nothing to look up, full access always.
  if (identity.role === 'admin' && !identity.email) return effectivePermissions('admin');

  if (!identity.email) return effectivePermissions(identity.role);

  // Real admins (Mayukh, or any other OTP-based admin) DO have a
  // Firestore record, and it can carry a stored override — specifically
  // adminPersonalAccess. This lookup used to be skipped entirely for any
  // admin (a leftover from before that field existed, when admins truly
  // had nothing worth reading from storage) — which meant a "non-Personal
  // admin" always silently got treated as full-access anyway.
  try {
    const db = getAdminDb();
    const snap = await db.collection('authorised_users').doc(identity.email).get();
    const stored = snap.exists ? (snap.data()!.permissions || {}) : {};
    return effectivePermissions(identity.role, stored);
  } catch (err) {
    console.warn('[authGuard] permissions lookup failed, using defaults', err);
    return effectivePermissions(identity.role);
  }
}

/** Resolves the current request's verified identity, or null if not authenticated / no longer authorised / session expired. */
async function resolveIdentity(request: NextRequest): Promise<SessionCookiePayload | null> {
  const parsed = await parseSessionCookie(request);
  if (!parsed) return null;

  // Hardcoded System Admin session. Its privileges are UNCHANGED — exempt from
  // every Firestore-based restriction and from per-member duration config, with
  // its session length fixed by the cookie's Max-Age (CLAUDE.md rule 4).
  //
  // 🔴 ONLY THE PROOF CHANGED. This was `!parsed?.email` — an ABSENCE, which
  // anyone can manufacture by deleting a field, and which an admin MEMBER hit
  // simply by clearing their own session cookie while the old boolean
  // `dutta_admin_session` survived. It is now a positive `sentinel` claim that
  // only `admin-login` issues and only a valid signature can carry.
  if (parsed.sentinel === true) return parsed;

  // Anything else must be an email-backed member session, re-verified below.
  // A signed cookie with neither a sentinel claim nor an email is malformed.
  if (!parsed.email) return null;

  // Email-based member session — re-verify against Firestore (cached).
  const verified = await getVerifiedMember(parsed.email);
  if (!verified) return null; // member was removed — revoke immediately

  // Enforce a force-logout, if an admin triggered one — any session
  // issued (loginAt) BEFORE that moment is invalidated immediately,
  // regardless of how much time was left on its normal duration. A fresh
  // login afterward gets a new loginAt and is unaffected.
  if (verified.forceLogoutAfter && (!parsed.loginAt || parsed.loginAt <= verified.forceLogoutAfter)) {
    return null;
  }

  // Enforce the per-member session duration. If the cookie predates this
  // feature and has no loginAt, skip the check (backward-compat — they'll
  // get a proper loginAt on their next fresh login regardless).
  if (parsed.loginAt) {
    const expiresAt = parsed.loginAt + verified.sessionDurationHours * 60 * 60 * 1000;
    if (Date.now() > expiresAt) return null; // session duration elapsed — force re-login
  }

  return { role: verified.role, name: verified.name, email: parsed.email, loginAt: parsed.loginAt };
}

export async function isAuthenticatedRequest(request: NextRequest): Promise<boolean> {
  return (await resolveIdentity(request)) !== null;
}

export async function isAdminRequest(request: NextRequest): Promise<boolean> {
  const identity = await resolveIdentity(request);
  return identity?.role === 'admin';
}

/**
 * True if the current request's identity has Personal-section access —
 * used to gate Finance and Travel (both restricted to Personal-access
 * identities, admin or general member alike), not just the Personal
 * Media/Files section itself. The hardcoded System Admin sentinel always
 * passes (exempt from every Firestore-based restriction, per authGuard's
 * existing sentinel exemption pattern) since getRequestPermissions()
 * already resolves it to adminPersonalAccess: true with no Firestore
 * lookup at all.
 */
export async function isPersonalAccessRequest(request: NextRequest): Promise<boolean> {
  const identity = await resolveIdentity(request);
  if (!identity) return false;
  const { hasPersonalAccess } = await import('./permissions');
  const permissions = await getRequestPermissions(request);
  if (!permissions) return false;
  return hasPersonalAccess(identity.role, permissions);
}

/**
 * Investment Horizon access — `/investments` and every sub-page and API route.
 *
 * 🔴 THIS IS THE REAL ENFORCEMENT POINT. The `dutta_session` cookie carries an
 * `investmentsAccess` field for the proxy's fast-path redirect, but that is a
 * UX convenience that goes stale between logins exactly like `role` does
 * (rule 20). Never gate anything on it server-side; call this.
 *
 * Two ways in, and only two:
 *   1. the System Admin sentinel — which has no Firestore record at all
 *      (rule 4), so it can never be expressed as a stored flag; and
 *   2. an explicit `investmentsAccess: true` grant, which only the System
 *      Admin can write (see the members route).
 *
 * Being an admin is NOT one of them. That is deliberate and differs from every
 * other capability in this app.
 */
export async function isInvestmentsAccessRequest(request: NextRequest): Promise<boolean> {
  if (await isSystemAdminRequest(request)) return true;
  const identity = await resolveIdentity(request);
  if (!identity) return false;
  const permissions = await getRequestPermissions(request);
  if (!permissions) return false;
  const { hasInvestmentsAccess } = await import('./permissions');
  return hasInvestmentsAccess(identity.role, permissions);
}

/**
 * True only for the literal hardcoded System Admin login (username
 * "Admin") — NOT any admin-role member logged in via OTP (e.g. Mayukh).
 * Used to gate the most sensitive, rarely-used actions: Hard Reset and
 * managing per-member session durations.
 */
export async function isSystemAdminRequest(request: NextRequest): Promise<boolean> {
  const identity = await resolveIdentity(request);
  const isSentinelEmail = !identity?.email || identity.email === 'admin@local';
  return identity?.role === 'admin' && identity?.name === 'Admin' && isSentinelEmail;
}

// Returns the CURRENT request's authoritative identity, re-verified against
// Firestore for email-based sessions (cached ~5 min). Never trust a
// name/role the client claims in a request body instead — browser-side JS
// state can go stale (e.g. a second tab still holding an old session), but
// this reflects who is really authorised right now.
export async function getSessionUser(request: NextRequest): Promise<{ name: string; role: string } | null> {
  const identity = await resolveIdentity(request);
  if (!identity) return null;
  return { name: identity.name, role: identity.role };
}
