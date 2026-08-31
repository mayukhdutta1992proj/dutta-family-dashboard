// src/lib/investments/hdfcSkyMcp.ts
// ─────────────────────────────────────────────────────────────────────────────
// Minimal MCP client for HDFC Sky — Indian stock holdings.
//
// ── 🔴 THE SESSION IS NEVER STORED. NOT ANYWHERE. ────────────────────────
//
// This is NOT the INDmoney arrangement, and the difference is the whole
// reason this file is written the way it is.
//
//   INDmoney  OAuth 2.1 + PKCE, and its authorization server DECLARES
//             `scopes_supported: ["portfolio:read","market:read"]`. The cap
//             sits on INDmoney's side of the trust boundary, so the stored
//             token has no order authority to mishandle. CLAUDE.md rule 23
//             permits persisting it for exactly that reason.
//
//   HDFC Sky  No OAuth discovery of any kind — every `.well-known` endpoint
//             404s. No scopes are declared anywhere. The `Login` tool hands
//             back `developer.hdfcsky.com/oapi/v1/login?api_key=…`, i.e. a
//             session minted by the TRADING API, the same one documenting
//             Place Order. And the MCP itself exposes `createPriceAlert`,
//             which writes to the account — so the session is provably not
//             read-only.
//
// That is rule 23's ❌ row: "Broker session JWT — moves money — never store."
//
// So the session id lives in the BROWSER, in React state, for one sync. It is
// passed to our route per request, used once, and never written to Firestore,
// a cookie, localStorage or a log. Holding it in server memory instead was
// rejected: on Vercel the login and the import can land on different lambda
// instances, so a module-level cache would be both unreliable AND a place
// where an order-capable credential silently accumulates.
//
// Closing the tab ends it. That is the intended lifetime.
// ─────────────────────────────────────────────────────────────────────────────

export const HDFC_SKY_MCP = 'https://api.hdfcsky.com/mcp';

/** Confirmed from the live server on 2026-08-30; it reports 2025-03-26. */
const PROTOCOL_VERSION = '2025-03-26';

const TIMEOUT_MS = 20_000;

export class HdfcSkyError extends Error {}
export class HdfcSkyNeedsLoginError extends HdfcSkyError {
  constructor() {
    super('The HDFC Sky session is not signed in.');
  }
}

interface JsonRpc {
  result?: unknown;
  error?: { code: number; message: string };
}

function parseBody(contentType: string, body: string): JsonRpc | null {
  if (contentType.includes('text/event-stream')) {
    for (const line of body.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try {
        return JSON.parse(payload) as JsonRpc;
      } catch {
        // keepalive frame — keep scanning
      }
    }
    return null;
  }
  try {
    return JSON.parse(body) as JsonRpc;
  } catch {
    return null;
  }
}

async function rpc(
  sessionId: string | null,
  method: string,
  params: Record<string, unknown> | undefined,
  id: number | null,
): Promise<{ body: JsonRpc | null; sessionId: string | null }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': PROTOCOL_VERSION,
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  const payload: Record<string, unknown> = { jsonrpc: '2.0', method };
  if (params) payload.params = params;
  if (id !== null) payload.id = id;

  const res = await fetch(HDFC_SKY_MCP, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  const returned = res.headers.get('mcp-session-id') || sessionId;
  if (res.status === 202) return { body: null, sessionId: returned };
  if (!res.ok) throw new HdfcSkyError(`HDFC Sky MCP ${method} returned ${res.status}`);

  const parsed = parseBody(res.headers.get('content-type') || '', await res.text());
  if (parsed?.error) throw new HdfcSkyError(`HDFC Sky MCP ${method}: ${parsed.error.message}`);
  return { body: parsed, sessionId: returned };
}

/** Opens a session and asks for the sign-in URL. Nothing is persisted. */
export async function beginLogin(): Promise<{ sessionId: string; loginUrl: string }> {
  const init = await rpc(null, 'initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'dutta-family-dashboard', version: '1.0.0' },
  }, 1);

  const sessionId = init.sessionId;
  if (!sessionId) throw new HdfcSkyError('HDFC Sky did not return a session.');

  await rpc(sessionId, 'notifications/initialized', undefined, null);

  const res = await rpc(sessionId, 'tools/call', { name: 'Login', arguments: {} }, 2);
  const text = textOf(res.body?.result);

  // The tool answers in prose with the URL embedded, e.g.
  // "you can now login using https://developer.hdfcsky.com/oapi/v1/login?…"
  const url = text.match(/https:\/\/\S+/)?.[0]?.replace(/[).,]+$/, '');
  if (!url) throw new HdfcSkyError('HDFC Sky did not return a sign-in link.');

  return { sessionId, loginUrl: url };
}

function textOf(result: unknown): string {
  const r = result as { content?: { type: string; text?: string }[] } | undefined;
  return (r?.content ?? []).map((c) => c.text ?? '').join('\n');
}

/**
 * Calls one tool on an already-signed-in session.
 *
 * `isError` with a session message is surfaced as NeedsLogin rather than a
 * generic failure — the caller has to tell "sign in again" apart from "the
 * broker is down", and a wrong message here sends the user to fix the wrong
 * thing (see PROJECT_MEMORY §40).
 */
export async function callTool(
  sessionId: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  const res = await rpc(sessionId, 'tools/call', { name, arguments: args }, 3);
  const result = res.body?.result as
    | { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean }
    | undefined;

  if (!result) return null;

  if (result.isError) {
    const msg = textOf(result);
    if (/session|login|expired|unauthori/i.test(msg)) throw new HdfcSkyNeedsLoginError();
    throw new HdfcSkyError(msg || `HDFC Sky tool ${name} reported an error.`);
  }

  if (result.structuredContent !== undefined) return unwrapDoubleEncoded(result.structuredContent);

  const text = textOf(result);
  if (!text) return null;
  try {
    return unwrapDoubleEncoded(JSON.parse(text));
  } catch {
    return text;
  }
}

/**
 * Same double-encoding guard the INDmoney client needs (see §39.1): a payload
 * wrapped as `{ result: "<json string>" }` walks as an object whose only value
 * is a string, and every scanner then finds nothing while reporting success.
 * Narrow by design — only a lone string `result` is unwrapped.
 */
function unwrapDoubleEncoded(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const obj = payload as Record<string, unknown>;
  if (typeof obj.result !== 'string') return payload;
  try {
    return JSON.parse(obj.result);
  } catch {
    return payload;
  }
}
