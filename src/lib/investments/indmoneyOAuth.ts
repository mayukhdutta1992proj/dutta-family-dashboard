// src/lib/investments/indmoneyOAuth.ts
// ─────────────────────────────────────────────────────────────────────────────
// OAuth 2.1 + PKCE client for INDmoney's first-party MCP server.
//
// WHY THIS EXISTS: an earlier architectural note claimed "the deployed app
// cannot call MCPs at all — MCP connects to a Claude client, not a Vercel
// server." That is WRONG, and was verified so on 2026-08-28. A remote MCP
// server is plain HTTP (Streamable HTTP + JSON-RPC) behind standard OAuth,
// and mcp.indmoney.com supports RFC 7591 dynamic client registration, so this
// app can be a first-class OAuth client. See PROJECT_MEMORY.md §18.
//
// 🔒 GUARDRAIL (CLAUDE.md rule 23): the token minted here is scope-limited to
// `portfolio:read`, enforced SERVER-SIDE by INDmoney — the resource metadata
// at /.well-known/oauth-protected-resource/mcp declares that as the only
// supported scope. It therefore CANNOT place an order, transfer funds, or
// change account settings. That is what makes storing it acceptable where a
// Groww Trade API token (order-capable) or a browser session JWT would not be.
//   - Request `portfolio:read` ONLY. Never widen to `market:read` (which the
//     authorization server also offers) without re-reading rule 23 — minimal
//     scope is the whole basis for storing this at all.
//   - Tokens live in Firestore, server-only, and are NEVER returned to the
//     client or embedded in a page. There is no client-side path to them.
// ─────────────────────────────────────────────────────────────────────────────

import { createHash, randomBytes } from 'node:crypto';
import { getAdminDb, withFirestoreRetry } from '@/lib/firebaseAdmin';

export const IND_ISSUER    = 'https://mcp.indmoney.com';
export const IND_AUTHORIZE = `${IND_ISSUER}/authorize`;
export const IND_TOKEN     = `${IND_ISSUER}/token`;
export const IND_REVOKE    = `${IND_ISSUER}/revoke`;
export const IND_REGISTER  = `${IND_ISSUER}/register`;
export const IND_MCP       = `${IND_ISSUER}/mcp`;

/** Minimal scope. Do not widen — see the guardrail note above. */
export const IND_SCOPE = 'portfolio:read';

const CONNECTION_COLLECTION = 'investment_connections';
const CONNECTION_DOC        = 'indmoney';

/** Refresh this many seconds before actual expiry, to avoid edge races. */
const EXPIRY_SKEW_SECONDS = 120;

export interface StoredConnection {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch seconds. */
  expiresAt: number;
  scope: string;
  connectedAt: number;
  lastRefreshedAt: number | null;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generatePkce(): PkcePair {
  const verifier  = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function generateState(): string {
  return b64url(randomBytes(16));
}

/**
 * Client credentials come from env, minted once via RFC 7591 dynamic client
 * registration against IND_REGISTER. These are NOT user credentials — they
 * identify this application, and grant nothing at all until a user completes
 * the consent flow on indmoney.com.
 */
export function getClientCredentials(): { clientId: string; clientSecret: string } | null {
  const clientId     = process.env.INDMONEY_CLIENT_ID;
  const clientSecret = process.env.INDMONEY_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/**
 * Must match a redirect URI registered with the OAuth client EXACTLY. Prefer
 * the explicit env var so production and local dev stay deterministic; fall
 * back to the request's own origin.
 */
export function getRedirectUri(requestOrigin: string): string {
  return process.env.INDMONEY_REDIRECT_URI || `${requestOrigin}/api/investments/indmoney/callback`;
}

export function buildAuthorizeUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    scope: IND_SCOPE,
    state: opts.state,
    code_challenge: opts.codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${IND_AUTHORIZE}?${q.toString()}`;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

async function postToken(body: URLSearchParams): Promise<TokenResponse> {
  const res = await fetch(IND_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
    cache: 'no-store',
  });
  const text = await res.text();
  if (!res.ok) {
    // Never echo the body verbatim — it can carry the code or secret back.
    // OAuth error CODES are safe and are the whole diagnostic value here
    // (invalid_grant, invalid_client, redirect_uri_mismatch...), so extract
    // just that field if the server returned JSON.
    let code = '';
    try {
      const j = JSON.parse(text) as { error?: string };
      if (typeof j.error === 'string') code = ` (${j.error})`;
    } catch {
      // non-JSON body — say nothing about it
    }
    throw new Error(`INDmoney token endpoint returned ${res.status}${code}`);
  }
  try {
    return JSON.parse(text) as TokenResponse;
  } catch {
    throw new Error('INDmoney token endpoint returned a non-JSON response');
  }
}

export async function exchangeCodeForToken(opts: {
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<StoredConnection> {
  const creds = getClientCredentials();
  if (!creds) throw new Error('INDmoney client credentials are not configured');

  const tok = await postToken(new URLSearchParams({
    grant_type: 'authorization_code',
    code: opts.code,
    redirect_uri: opts.redirectUri,
    code_verifier: opts.codeVerifier,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
  }));

  const now = Math.floor(Date.now() / 1000);
  return {
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token ?? null,
    expiresAt: now + (tok.expires_in ?? 3600),
    scope: tok.scope ?? IND_SCOPE,
    connectedAt: now,
    lastRefreshedAt: null,
  };
}

export async function refreshConnection(existing: StoredConnection): Promise<StoredConnection> {
  const creds = getClientCredentials();
  if (!creds) throw new Error('INDmoney client credentials are not configured');
  if (!existing.refreshToken) throw new Error('No refresh token stored — reconnect required');

  const tok = await postToken(new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: existing.refreshToken,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
  }));

  const now = Math.floor(Date.now() / 1000);
  return {
    accessToken: tok.access_token,
    // Some servers rotate the refresh token; keep the old one if absent.
    refreshToken: tok.refresh_token ?? existing.refreshToken,
    expiresAt: now + (tok.expires_in ?? 3600),
    scope: tok.scope ?? existing.scope,
    connectedAt: existing.connectedAt,
    lastRefreshedAt: now,
  };
}

export async function saveConnection(conn: StoredConnection): Promise<void> {
  const db = getAdminDb();
  await db.collection(CONNECTION_COLLECTION).doc(CONNECTION_DOC).set(conn);
}

/**
 * A Firestore read that never returns is worse than one that fails fast — a
 * page stuck on "Loading" gives no signal to act on. This bounds every read
 * in this module so a slow/unreachable Firestore degrades to a clear error
 * within FIRESTORE_TIMEOUT_MS instead of hanging the whole route.
 */
const FIRESTORE_TIMEOUT_MS = 8000;

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

export async function loadConnection(): Promise<StoredConnection | null> {
  // Retry, not just a timeout. This read had a hard 8s cap and NO retry while
  // every other Firestore read in the feature goes through withFirestoreRetry
  // — so a single slow cold-start call (the first request in a fresh server
  // process also has to mint a Google OAuth token before the read itself) threw,
  // and the caller could only report "INDmoney status unknown". A transient
  // blip in OUR storage was being surfaced as doubt about the BROKER.
  const snap = await withFirestoreRetry(() => {
    const db = getAdminDb();
    return withTimeout(
      db.collection(CONNECTION_COLLECTION).doc(CONNECTION_DOC).get(),
      FIRESTORE_TIMEOUT_MS,
      'Firestore read (investment_connections/indmoney)',
    );
  });
  if (!snap.exists) return null;
  return snap.data() as StoredConnection;
}

export async function clearConnection(): Promise<void> {
  const db = getAdminDb();
  await db.collection(CONNECTION_COLLECTION).doc(CONNECTION_DOC).delete();
}

/**
 * Returns a currently-valid access token, refreshing and re-persisting it if
 * it has expired (or is about to). Returns null when no connection exists —
 * callers should treat that as "not connected", never as an error.
 *
 * SERVER-SIDE USE ONLY. Do not return this value from any route.
 */
export async function getValidAccessToken(): Promise<string | null> {
  const conn = await loadConnection();
  if (!conn) return null;

  const now = Math.floor(Date.now() / 1000);
  if (conn.expiresAt - EXPIRY_SKEW_SECONDS > now) return conn.accessToken;

  const refreshed = await refreshConnection(conn);
  await saveConnection(refreshed);
  return refreshed.accessToken;
}
