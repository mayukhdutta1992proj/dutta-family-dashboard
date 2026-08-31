// src/app/api/investments/cas-reminder/route.ts
// GET  — should the CAS prompt be shown right now?
// POST — record an upload or a dismissal, resetting the 6-month clock.
//
// 🔒 Records a timestamp and one word. Nothing from the statement, ever.

import { NextRequest, NextResponse } from 'next/server';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import { CAS_REMINDER_INTERVAL_DAYS, casPromptState } from '@/lib/investments/casReminder';
import { loadCasReminder, saveCasReminder } from '@/lib/investments/investmentStore';

async function guard(request: NextRequest) {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }
  return null;
}

export async function GET(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  const missing = Number(request.nextUrl.searchParams.get('missingDates') ?? '0');
  const last = await loadCasReminder();

  return NextResponse.json({
    last,
    intervalDays: CAS_REMINDER_INTERVAL_DAYS,
    state: casPromptState({ holdingsMissingDates: Number.isFinite(missing) ? missing : 0, last }),
  });
}

export async function POST(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  let body: { action?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Expected a JSON body.' }, { status: 400 });
  }
  if (body.action !== 'uploaded' && body.action !== 'dismissed') {
    return NextResponse.json({ error: 'action must be "uploaded" or "dismissed".' }, { status: 400 });
  }

  try {
    await saveCasReminder(body.action);
  } catch {
    return NextResponse.json({ error: 'Could not save that just now.' }, { status: 502 });
  }
  return NextResponse.json({ ok: true, action: body.action, intervalDays: CAS_REMINDER_INTERVAL_DAYS });
}
