// src/app/api/investments/indmoney/status/route.ts
// GET    — is INDmoney connected, and with what scope? (never returns a token)
// DELETE — revoke at INDmoney and delete the stored connection.
//
// 🔒 The access and refresh tokens are deliberately absent from every response
// shape here. Nothing outside the server ever needs them. See CLAUDE.md rule 23.

import { NextRequest, NextResponse } from 'next/server';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import {
  IND_REVOKE,
  clearConnection,
  getClientCredentials,
  loadConnection,
} from '@/lib/investments/indmoneyOAuth';
import { computeIndmoneySignal } from '@/lib/investments/indmoneySignal';
import { loadSyncRecord } from '@/lib/investments/investmentStore';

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

  const configured = !!getClientCredentials();
  const lastSync = await loadSyncRecord();

  if (!configured) {
    return NextResponse.json({
      configured: false,
      connected: false,
      signal: computeIndmoneySignal({ configured: false, connected: false, lastSync }),
    });
  }

  // Same resilience rule as every other route here: an unhandled Firestore
  // error returned a 500 with an EMPTY body, which the client could not even
  // parse. Third time this exact gap has appeared — see PROJECT_MEMORY
  // §21/§24. `connected: null` means unknown, never a wrong `false`.
  let conn;
  try {
    conn = await loadConnection();
  } catch {
    return NextResponse.json({
      configured: true,
      connected: null,
      error: 'Could not read the stored connection right now.',
      // `null` is UNKNOWN, not disconnected — the signal renders it amber.
      signal: computeIndmoneySignal({ configured: true, connected: null, lastSync }),
    });
  }
  if (!conn) {
    return NextResponse.json({
      configured: true,
      connected: false,
      signal: computeIndmoneySignal({ configured: true, connected: false, lastSync }),
    });
  }

  const now = Math.floor(Date.now() / 1000);
  return NextResponse.json({
    configured: true,
    connected: true,
    scope: conn.scope,
    connectedAt: conn.connectedAt,
    expiresAt: conn.expiresAt,
    expired: conn.expiresAt <= now,
    canRefresh: !!conn.refreshToken,
    lastRefreshedAt: conn.lastRefreshedAt,
    lastSync,
    signal: computeIndmoneySignal({
      configured: true,
      connected: true,
      expired: conn.expiresAt <= now,
      canRefresh: !!conn.refreshToken,
      lastSync,
    }),
  });
}

export async function DELETE(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  const conn  = await loadConnection();
  const creds = getClientCredentials();

  // Best-effort revoke upstream. Whether or not INDmoney accepts it, the
  // local copy is deleted — a token we no longer hold cannot be misused from
  // here, and leaving a stale record would misreport the connection state.
  if (conn && creds) {
    try {
      await fetch(IND_REVOKE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: conn.refreshToken ?? conn.accessToken,
          client_id: creds.clientId,
          client_secret: creds.clientSecret,
        }).toString(),
        cache: 'no-store',
      });
    } catch {
      // Ignored deliberately — see above.
    }
  }

  await clearConnection();
  return NextResponse.json({ connected: false });
}
