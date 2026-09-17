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

const { signSession, verifySession } = await import('../../src/lib/sessionSignature');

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
