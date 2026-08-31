// src/app/api/investments/indmoney/callback/route.ts
// Receives the authorization code from INDmoney and exchanges it for tokens.
//
// The exchanged tokens are written straight to Firestore and are NEVER
// returned to the browser — the redirect back to /investments carries only a
// status flag. See CLAUDE.md rule 23.

import { NextRequest, NextResponse } from 'next/server';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import { exchangeCodeForToken, saveConnection } from '@/lib/investments/indmoneyOAuth';

const FLOW_COOKIE = 'ind_oauth_flow';

function backToPage(request: NextRequest, params: Record<string, string>) {
  const url = request.nextUrl.clone();
  // Land on the small "done" page rather than /investments directly: when the
  // flow was started in a popup, that page reports back to the opener and
  // closes itself. Opened directly it forwards to /investments anyway, so
  // this is safe for both entry points.
  url.pathname = '/investments/indmoney-done';
  url.search = '';
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const response = NextResponse.redirect(url);
  // The flow cookie is single-use — clear it on every outcome, success or not.
  response.cookies.set(FLOW_COOKIE, '', { path: '/api/investments/indmoney', maxAge: 0 });
  return response;
}

export async function GET(request: NextRequest) {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }

  const params = request.nextUrl.searchParams;

  // The user declined consent, or INDmoney rejected the request.
  const oauthError = params.get('error');
  if (oauthError) {
    return backToPage(request, { ind: 'denied' });
  }

  const code  = params.get('code');
  const state = params.get('state');
  if (!code || !state) {
    return backToPage(request, { ind: 'invalid' });
  }

  const raw = request.cookies.get(FLOW_COOKIE)?.value;
  if (!raw) {
    // Cookie expired (10 min TTL) or the flow was never started here.
    return backToPage(request, { ind: 'expired' });
  }

  let flow: { verifier?: string; state?: string; redirectUri?: string };
  try {
    flow = JSON.parse(raw);
  } catch {
    return backToPage(request, { ind: 'invalid' });
  }

  // CSRF defence: the state echoed back must match the one we issued.
  if (!flow.state || !flow.verifier || !flow.redirectUri || flow.state !== state) {
    return backToPage(request, { ind: 'state_mismatch' });
  }

  try {
    const conn = await exchangeCodeForToken({
      code,
      codeVerifier: flow.verifier,
      redirectUri: flow.redirectUri,
    });
    await saveConnection(conn);
    return backToPage(request, { ind: 'connected' });
  } catch (err) {
    // The USER-FACING result stays generic — the code, verifier and client
    // secret must never reach a URL. But swallowing the error entirely left
    // the failure undiagnosable, so log a SAFE summary server-side: the error
    // name and message only, never the request body or any credential.
    // exchangeCodeForToken() already throws messages shaped for this (e.g.
    // "INDmoney token endpoint returned 400") rather than echoing responses.
    console.error(
      '[indmoney callback] token exchange failed:',
      err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error',
    );
    return backToPage(request, { ind: 'exchange_failed' });
  }
}
