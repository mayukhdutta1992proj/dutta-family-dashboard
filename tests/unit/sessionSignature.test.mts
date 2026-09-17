// tests/unit/sessionSignature.test.mts
//
// The session cookie was plain JSON that the guard parsed and trusted, so
// `dutta_session={"name":"Admin","role":"admin"}` in any browser granted full
// System Admin. These tests pin the attacks, not just the happy path — each
// case below was reachable in production before this module existed.
//
// Run with `npm run test:unit`.

import test from 'node:test';
import assert from 'node:assert/strict';

process.env.SESSION_SECRET = 'test-secret-at-least-thirty-two-chars-long';

const { signSession, verifySession, checkAdminCredentials, generateOtp } = await import('../../src/lib/sessionSignature');

test('a genuine System Admin session round-trips with its privileges intact', async () => {
  // The account is unchanged: same username, same exemptions. Only the proof
  // differs — a signed `sentinel` claim instead of a missing email.
  const cookie = await signSession({
    role: 'admin', name: 'Admin', email: 'admin@local', sentinel: true,
    personalAccess: true, investmentsAccess: true,
  });
  const claims = await verifySession(cookie);
  assert.equal(claims?.sentinel, true, 'System Admin must still resolve as the sentinel');
  assert.equal(claims?.role, 'admin');
  assert.equal(claims?.investmentsAccess, true);
});

test('🔴 a hand-written cookie claiming admin is REJECTED', async () => {
  // The original exploit, verbatim: no password, no OTP, full access.
  const forged = JSON.stringify({ name: 'Admin', role: 'admin', email: 'admin@local' });
  assert.equal(await verifySession(forged), null, 'raw JSON must never authenticate');
  assert.equal(await verifySession(Buffer.from(forged).toString('base64url')), null);
  assert.equal(await verifySession(`${Buffer.from(forged).toString('base64url')}.notasignature`), null);
});

test('🔴 a member cannot escalate by editing or dropping fields', async () => {
  // A restricted admin MEMBER, correctly scoped by Firestore.
  const real = await signSession({ role: 'admin', name: 'Sibling', email: 'sib@example.com', personalAccess: false });
  assert.equal((await verifySession(real))?.sentinel, undefined, 'a member is never the sentinel');

  // Re-signing is impossible without the secret, so tampering means editing the
  // payload and keeping the old signature — which no longer matches.
  const [payload, signature] = real.split('.');
  const edited = JSON.parse(Buffer.from(payload, 'base64url').toString());
  edited.sentinel = true;
  delete edited.email; // the old `!parsed?.email` escalation
  const tampered = `${Buffer.from(JSON.stringify(edited)).toString('base64url')}.${signature}`;
  assert.equal(await verifySession(tampered), null, 'edited payload must fail the signature check');
});

test('🔴 a signature from a DIFFERENT secret is rejected', async () => {
  const cookie = await signSession({ role: 'admin', name: 'Admin', sentinel: true });
  const original = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = 'a-completely-different-secret-thirty-two+';
  assert.equal(await verifySession(cookie), null, 'rotating the secret invalidates old sessions');
  process.env.SESSION_SECRET = original;
});

test('🔴 with no secret configured it FAILS CLOSED, never open', async () => {
  const cookie = await signSession({ role: 'admin', name: 'Admin', sentinel: true });
  const original = process.env.SESSION_SECRET;

  // A deployment that forgot the env var must reject every session rather than
  // silently reopening the bypass this module closes.
  for (const bad of [undefined, '', 'too-short']) {
    if (bad === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = bad;
    assert.equal(await verifySession(cookie), null, `verify must refuse with secret=${String(bad)}`);
    await assert.rejects(() => signSession({ role: 'admin', name: 'Admin' }), /SESSION_SECRET/);
  }
  process.env.SESSION_SECRET = original;
});

test('malformed and empty cookies are rejected without throwing', async () => {
  for (const v of [undefined, null, '', '.', 'a.', '.b', 'no-dot', 'a.b.c', '!!!.???']) {
    assert.equal(await verifySession(v as string | undefined), null, JSON.stringify(v));
  }
  // Signed, but not a session: the shape check still has to hold.
  const notASession = await signSession({ foo: 'bar' } as never);
  assert.equal(await verifySession(notASession), null, 'a signed blob must still look like a session');
});

test('non-ASCII names survive the round-trip', async () => {
  const claims = await verifySession(await signSession({ role: 'general', name: 'Mayukh Dutta — দত্ত', email: 'a@b.c' }));
  assert.equal(claims?.name, 'Mayukh Dutta — দত্ত');
});

// ── System Admin credentials ───────────────────────────────────────────────

test('🔴 with no ADMIN_PASSWORD, Admin/Admin is REFUSED — no fallback', () => {
  // The old route accepted `Admin`/`Admin` whenever the variable was missing.
  assert.equal(checkAdminCredentials('Admin', 'Admin', {}), 'not_configured');
  assert.equal(checkAdminCredentials('Admin', '', { ADMIN_PASSWORD: '' }), 'not_configured');
  assert.equal(checkAdminCredentials('Admin', 'Admin', { ADMIN_USERNAME: 'Admin' }), 'not_configured');
});

test('the System Admin still signs in with the configured password', () => {
  const env = { ADMIN_USERNAME: 'Admin', ADMIN_PASSWORD: 'a-strong-test-password' };
  assert.equal(checkAdminCredentials('Admin', 'a-strong-test-password', env), 'ok');
  // Username keeps its 'Admin' default — it is the identity (rule 4), not a secret.
  assert.equal(checkAdminCredentials('Admin', 'a-strong-test-password', { ADMIN_PASSWORD: 'a-strong-test-password' }), 'ok');
});

test('wrong or malformed credentials are rejected', () => {
  const env = { ADMIN_USERNAME: 'Admin', ADMIN_PASSWORD: 'a-strong-test-password' };
  assert.equal(checkAdminCredentials('Admin', 'Admin', env), 'invalid', 'the old default no longer works');
  assert.equal(checkAdminCredentials('admin', 'a-strong-test-password', env), 'invalid', 'username is case-sensitive');
  assert.equal(checkAdminCredentials('Admin', 'a-strong-test-password ', env), 'invalid');
  assert.equal(checkAdminCredentials('Admin', undefined, env), 'invalid');
  assert.equal(checkAdminCredentials({}, ['a-strong-test-password'], env), 'invalid', 'non-strings never match');
});

// ── One-time sign-in codes ─────────────────────────────────────────────────

test('sign-in codes are always six digits, 100000–999999', () => {
  for (let i = 0; i < 5000; i++) {
    const code = generateOtp();
    assert.match(code, /^[1-9]\d{5}$/);
  }
});

test('sign-in codes are spread across the range, not clustered', () => {
  // A coarse sanity check that the generator is actually random — not a
  // statistical proof. 20,000 draws over 9 leading digits: each should land
  // near 2,222; a broken generator (constant, or stuck in a band) fails hard.
  const counts = new Array(10).fill(0);
  const seen = new Set<string>();
  for (let i = 0; i < 20000; i++) {
    const code = generateOtp();
    counts[Number(code[0])]++;
    seen.add(code);
  }
  assert.equal(counts[0], 0);
  for (let d = 1; d <= 9; d++) assert.ok(counts[d] > 1800 && counts[d] < 2700, `leading ${d}: ${counts[d]}`);
  assert.ok(seen.size > 19000, `expected mostly distinct codes, got ${seen.size}`);
});
