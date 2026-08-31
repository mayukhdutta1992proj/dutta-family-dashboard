// src/app/api/investments/indmoney/authorize/route.ts
// Starts the INDmoney OAuth 2.1 + PKCE flow.
//
// Redirects the browser to INDmoney's own login page. Note what INDmoney does
// with the request: it substitutes its OWN internal client_id and its OWN
// redirect (mcp.indmoney.com/auth-callback) for the credential step, so the
// mobile number, OTP and MPIN are entered on indmoney.com and never touch this
// app. This app only ever receives an authorization code at the end.
//
// 🔒 Requests `portfolio:read` ONLY — see CLAUDE.md rule 23.

import { NextRequest, NextResponse } from 'next/server';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import {
  buildAuthorizeUrl,
  generatePkce,
  generateState,
  getClientCredentials,
  getRedirectUri,
} from '@/lib/investments/indmoneyOAuth';

/** The PKCE verifier and state only need to survive one round trip. */
const FLOW_COOKIE = 'ind_oauth_flow';
const FLOW_TTL_SECONDS = 600;

export async function GET(request: NextRequest) {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }

  const creds = getClientCredentials();
  if (!creds) {
    return NextResponse.json(
      { error: 'INDmoney is not configured. INDMONEY_CLIENT_ID / INDMONEY_CLIENT_SECRET are unset.' },
      { status: 501 },
    );
  }

  const redirectUri = getRedirectUri(request.nextUrl.origin);
  const { verifier, challenge } = generatePkce();
  const state = generateState();

  const authorizeUrl = buildAuthorizeUrl({
    clientId: creds.clientId,
    redirectUri,
    state,
    codeChallenge: challenge,
  });

  const response = NextResponse.redirect(authorizeUrl);

  // httpOnly so no client script can read the verifier; 'lax' so the cookie
  // still arrives on the top-level GET navigation back from indmoney.com.
  response.cookies.set(FLOW_COOKIE, JSON.stringify({ verifier, state, redirectUri }), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/investments/indmoney',
    maxAge: FLOW_TTL_SECONDS,
  });

  return response;
}
