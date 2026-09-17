// src/lib/sessionSignature.ts
//
// Signs and verifies the `dutta_session` cookie.
//
// 🔴 WHY THIS EXISTS. The cookie used to be plain JSON that `authGuard.ts`
// read with `JSON.parse` and trusted verbatim. Anyone could type
// `dutta_session={"name":"Admin","role":"admin"}` into their own browser and
// become System Admin — no password, no OTP, no log entry — because the
// sentinel test was an ABSENCE (`!parsed?.email`) and absence is trivial to
// manufacture. Every other control in the app (the deny-all Firestore rules,
// the three-layer permission model, the System-Admin-only grant path) sat
// behind that one unverified string.
//
// 🔴 WHY IT IS ITS OWN MODULE AND NOT PART OF `authGuard.ts` (rule 58's
// exception). `src/proxy.ts` must verify the same cookie, and it runs on the
// EDGE runtime — it cannot import `authGuard.ts`, which pulls in
// `firebase-admin`, nor `node:crypto`. So this module uses Web Crypto only,
// which exists in both runtimes, and imports nothing.
//
// Format: `<base64url(payload JSON)>.<base64url(HMAC-SHA256)>`.

const ENCODER = new TextEncoder();

/**
 * 🔴 FAILS CLOSED. With no secret configured, `verify` returns null and `sign`
 * throws — so a deployment missing `SESSION_SECRET` rejects every login rather
 * than silently reopening the bypass this module exists to close. Set the
 * variable BEFORE deploying: the order matters.
 */
function secret(): string | null {
  const s = process.env.SESSION_SECRET;
  return typeof s === 'string' && s.length >= 32 ? s : null;
}

function b64urlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(s: string): Uint8Array {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + (padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4))));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function hmac(data: string, key: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    ENCODER.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return b64urlEncode(new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, ENCODER.encode(data))));
}

/**
 * Length-independent comparison. A `===` on the signature leaks, through
 * timing, how many leading characters were correct — enough to reconstruct a
 * valid signature byte by byte given enough attempts.
 */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The claims carried in the cookie. */
export interface SessionClaims {
  name: string;
  role: string;
  /** Absent for the System Admin sentinel, which has no Firestore record. */
  email?: string;
  /**
   * 🔴 THE SYSTEM ADMIN MARKER — a POSITIVE, SIGNED claim.
   *
   * Privilege is never again inferred from a missing field. `admin-login` is
   * the only route that sets this, so a member who deletes `email` from their
   * own cookie no longer lands in the sentinel branch — the escalation that
   * needed no forgery at all, just devtools.
   */
  sentinel?: true;
  loginAt?: number;
  personalAccess?: boolean;
  investmentsAccess?: boolean;
}

export async function signSession(claims: SessionClaims): Promise<string> {
  const key = secret();
  if (!key) {
    throw new Error('SESSION_SECRET is not set (min 32 chars) — refusing to issue an unsigned session.');
  }
  const payload = b64urlEncode(ENCODER.encode(JSON.stringify(claims)));
  return `${payload}.${await hmac(payload, key)}`;
}

/**
 * Returns the claims only if the signature is valid, else null.
 *
 * A legacy UNSIGNED cookie (no `.`, or a bad signature) is rejected outright.
 * Accepting it "for compatibility" would leave the bypass open for as long as
 * any old cookie survived, which is the whole vulnerability. Everyone signs in
 * once more after this ships; that is the intended cost.
 */
// ── System Admin credentials ───────────────────────────────────────────────

export type AdminCredentialCheck = 'ok' | 'invalid' | 'not_configured';

/**
 * Checks the System Admin username/password against the environment.
 *
 * 🔴 NO PASSWORD FALLBACK. This used to be `ADMIN_PASSWORD || 'Admin'`, so a
 * deployment that lost or never set the variable accepted `Admin`/`Admin` — a
 * password anyone could guess, guarding the one account exempt from every
 * restriction. A missing password now returns `not_configured` and the route
 * refuses to sign anyone in as Admin, failing closed like `SESSION_SECRET`.
 *
 * The USERNAME keeps its `'Admin'` default: it is the account's name (rule 4),
 * not a secret, and changing it would change the System Admin's identity.
 *
 * Both comparisons run in constant time and BOTH always run, so the response
 * time says nothing about whether the username alone was right.
 */
export function checkAdminCredentials(
  username: unknown,
  password: unknown,
  env: Record<string, string | undefined> = process.env,
): AdminCredentialCheck {
  const expectedUser = env.ADMIN_USERNAME || 'Admin';
  const expectedPass = env.ADMIN_PASSWORD;
  if (!expectedPass) return 'not_configured';
  if (typeof username !== 'string' || typeof password !== 'string') return 'invalid';
  const userOk = constantTimeEqual(username, expectedUser);
  const passOk = constantTimeEqual(password, expectedPass);
  return userOk && passOk ? 'ok' : 'invalid';
}

// ── One-time sign-in codes ─────────────────────────────────────────────────

/**
 * A 6-digit code (100000–999999) from the platform's CSPRNG.
 *
 * 🔴 NOT `Math.random()`. That generator is not cryptographically secure —
 * its internal state can be recovered from observed outputs, and a sign-in
 * code is exactly the value an attacker wants to predict. Rejection sampling
 * removes modulo bias, so every code is equally likely.
 */
export function generateOtp(): string {
  const RANGE = 900_000;
  const limit = 2 ** 32 - (2 ** 32 % RANGE);
  const buf = new Uint32Array(1);
  do {
    crypto.getRandomValues(buf);
  } while (buf[0] >= limit);
  return String(100_000 + (buf[0] % RANGE));
}

export async function verifySession(value: string | undefined | null): Promise<SessionClaims | null> {
  const key = secret();
  if (!key || !value) return null;

  const dot = value.lastIndexOf('.');
  if (dot <= 0 || dot === value.length - 1) return null;

  const payload = value.slice(0, dot);
  const signature = value.slice(dot + 1);

  let expected: string;
  try {
    expected = await hmac(payload, key);
  } catch {
    return null;
  }
  if (!constantTimeEqual(signature, expected)) return null;

  try {
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(payload))) as SessionClaims;
    // Shape check: a signed blob still has to look like a session.
    if (!claims || typeof claims.name !== 'string' || typeof claims.role !== 'string') return null;
    return claims;
  } catch {
    return null;
  }
}
