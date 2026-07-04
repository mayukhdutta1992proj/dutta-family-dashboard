// tests/api/security.spec.ts
// Direct API tests, bypassing the UI entirely — these are the tests most
// likely to catch a bug fixed at the UI layer but still exploitable via a
// raw request (curl, Postman, etc.).

import { test, expect } from '@playwright/test';

test.describe('API-level security', () => {
  test('cron routes reject requests without the correct secret', async ({ request }) => {
    const res1 = await request.get('/api/cron/check-expiring-docs');
    expect(res1.status()).toBe(401);

    const res2 = await request.get('/api/cron/check-expiring-docs?secret=definitely-wrong');
    expect(res2.status()).toBe(401);

    const res3 = await request.get('/api/cron/check-appointments');
    expect(res3.status()).toBe(401);
  });

  test('cron routes accept the correct secret', async ({ request }) => {
    test.skip(!process.env.CRON_SECRET, 'Set CRON_SECRET to run this test');
    const res = await request.get(`/api/cron/check-expiring-docs?secret=${process.env.CRON_SECRET}`);
    expect(res.status()).toBe(200);
  });

  test('drive upload route rejects unauthenticated requests', async ({ request }) => {
    const res = await request.post('/api/drive/upload', {
      multipart: { docName: 'test' },
    });
    expect(res.status()).toBe(401);
  });

  test('drive delete route rejects non-admin requests', async ({ request }) => {
    const res = await request.delete('/api/drive/delete', {
      data: { fileId: 'irrelevant' },
    });
    // No session at all also counts as "not admin" — expect 401 or 403
    expect([401, 403]).toContain(res.status());
  });

  test('finance API rejects unauthenticated GET', async ({ request }) => {
    const res = await request.get('/api/finance');
    expect(res.status()).toBe(403); // finance uses isAdminRequest, which returns 403 for both unauthenticated and non-admin
  });

  test('members API rejects unauthenticated GET', async ({ request }) => {
    const res = await request.get('/api/admin/members');
    expect(res.status()).toBe(403);
  });
});
