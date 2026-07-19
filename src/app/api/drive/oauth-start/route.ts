// src/app/api/drive/oauth-start/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Starts the "Connect New Google Drive Account" flow — or, if a
// ?reconnectId=<drive_accounts doc id> query param is present, the
// "Reconnect" flow: re-authorizes the SAME already-connected account to
// get a fresh refresh token, without creating a duplicate entry or
// touching any documents already stored there. Needed because a token
// generated while the OAuth app was still in "Testing" publishing status
// expires after 7 days — reconnecting after publishing to Production
// fixes it permanently for that account.
//
// ⚠️ One-time manual step required in Google Cloud Console: add this app's
// production callback URL (https://your-domain/api/drive/oauth-callback)
// to the OAuth Client ID's list of Authorized redirect URIs — the same
// place localhost:8080/callback was added during initial setup.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { isSystemAdminRequest } from '@/lib/authGuard';
import crypto from 'crypto';

export async function GET(request: NextRequest) {
  if (!(await isSystemAdminRequest(request))) {
    return NextResponse.json(
      { error: 'Only the system Admin account can connect a new Drive account.' },
      { status: 403 }
    );
  }

  const reconnectId = request.nextUrl.searchParams.get('reconnectId');

  const redirectUri = `${request.nextUrl.origin}/api/drive/oauth-callback`;
  const state = crypto.randomBytes(16).toString('hex'); // basic CSRF protection

  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!,
    redirect_uri: redirectUri,
    response_type: 'code',
    // drive.file: only touches files this app creates, same as the
    // original account. email/profile: just to show a friendly label
    // ("someone@gmail.com") for the connected account in the admin panel.
    scope: [
      'https://www.googleapis.com/auth/drive.file',
      'email',
      'profile',
    ].join(' '),
    access_type: 'offline',
    prompt: 'consent', // forces a refresh_token to be issued every time
    state,
  });

  const res = NextResponse.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  res.cookies.set('drive_oauth_state', state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 600, // 10 minutes — just long enough to complete the consent flow
  });
  if (reconnectId) {
    res.cookies.set('drive_oauth_reconnect_id', reconnectId, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: 600,
    });
  }
  return res;
}
