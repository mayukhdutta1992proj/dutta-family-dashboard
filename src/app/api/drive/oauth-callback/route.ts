// src/app/api/drive/oauth-callback/route.ts
// Completes the "Connect New Google Drive Account" flow started by
// oauth-start — exchanges the authorization code for a refresh token and
// either saves a NEW account to Firestore (drive_accounts collection), or,
// if this was a "Reconnect" (an existing account's expired token being
// refreshed), updates that SAME existing document in place — so any
// documents already stored there keep working, with no duplicate entry.

import { NextRequest, NextResponse } from 'next/server';
import { isSystemAdminRequest } from '@/lib/authGuard';
import { getAdminDb } from '@/lib/firebaseAdmin';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';

function redirectToFamily(origin: string, status: 'connected' | 'error', message?: string) {
  const url = new URL('/media-files', origin);
  url.searchParams.set('driveConnect', status);
  if (message) url.searchParams.set('driveConnectMsg', message);
  return NextResponse.redirect(url);
}

export async function GET(request: NextRequest) {
  const origin = request.nextUrl.origin;

  if (!(await isSystemAdminRequest(request))) {
    return redirectToFamily(origin, 'error', 'Only the system Admin account can connect a Drive account.');
  }

  const code  = request.nextUrl.searchParams.get('code');
  const state = request.nextUrl.searchParams.get('state');
  const error = request.nextUrl.searchParams.get('error');
  const savedState = request.cookies.get('drive_oauth_state')?.value;
  const reconnectId = request.cookies.get('drive_oauth_reconnect_id')?.value;

  if (error) {
    return redirectToFamily(origin, 'error', 'Connection cancelled.');
  }
  if (!code || !state || state !== savedState) {
    return redirectToFamily(origin, 'error', 'Invalid or expired request. Please try again.');
  }

  try {
    const redirectUri = `${origin}/api/drive/oauth-callback`;

    const tokenRes = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID!,
        client_secret: process.env.GOOGLE_CLIENT_SECRET!,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });
    const tokenData = await tokenRes.json();

    if (!tokenData.refresh_token) {
      console.error('[drive/oauth-callback] No refresh_token returned', tokenData);
      return redirectToFamily(origin, 'error', 'Google did not return a refresh token. Please try connecting again.');
    }

    // Friendly label for the admin panel — the connected account's email
    let label = 'Connected Drive account';
    try {
      const userRes = await fetch(USERINFO_URL, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      const userData = await userRes.json();
      if (userData.email) label = userData.email;
    } catch {
      // non-critical — falls back to the generic label above
    }

    const db = getAdminDb();

    if (reconnectId) {
      // Reconnect — update the SAME existing account's token in place.
      // Never creates a new entry, so every document already stored there
      // (driveAccountId pointing at this same id) keeps working untouched.
      const ref = db.collection('drive_accounts').doc(reconnectId);
      const snap = await ref.get();
      if (!snap.exists) {
        return redirectToFamily(origin, 'error', 'That drive account no longer exists.');
      }
      await ref.update({ refreshToken: tokenData.refresh_token, reconnectedAt: new Date() });

      const res = redirectToFamily(origin, 'connected', `${label} reconnected`);
      res.cookies.delete('drive_oauth_state');
      res.cookies.delete('drive_oauth_reconnect_id');
      return res;
    }

    await db.collection('drive_accounts').add({
      label,
      refreshToken: tokenData.refresh_token,
      addedAt: new Date(),
      addedBy: 'Admin',
    });

    const res = redirectToFamily(origin, 'connected', label);
    res.cookies.delete('drive_oauth_state');
    return res;
  } catch (err: any) {
    console.error('[drive/oauth-callback Error]', err);
    return redirectToFamily(origin, 'error', 'Something went wrong connecting the account.');
  }
}
