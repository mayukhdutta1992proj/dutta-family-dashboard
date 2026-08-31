// src/lib/investments/indmoneyMcp.ts
// ─────────────────────────────────────────────────────────────────────────────
// Minimal MCP client for mcp.indmoney.com — Streamable HTTP + JSON-RPC 2.0.
//
// No SDK: an MCP server is just HTTP POSTs carrying JSON-RPC, so `fetch` plus
// JSON is enough. This keeps the dependency count at zero (₹0/month constraint
// and one less supply-chain surface).
//
// 🔒 Every call here is a READ. The bearer token is scope-capped to
// `portfolio:read` by INDmoney's own authorization server, so no tool this
// client can reach is capable of placing an order or moving money. See
// CLAUDE.md rule 23.
// ─────────────────────────────────────────────────────────────────────────────

// SCOPE NOTE (2026-08-29): INDmoney now covers Indian mutual funds as well as
// US stocks and ETFs. Earlier notes in this repo describing it as a US-only
// source are out of date. It still carries NO acquisition dates and is not
// lot-level, so it updates units and value — never tax or ELSS lock-in.

import { IND_MCP, getValidAccessToken } from './indmoneyOAuth';

const PROTOCOL_VERSION = '2025-06-18';

/** No call to INDmoney should be able to hang the page indefinitely. */
const MCP_TIMEOUT_MS = 10000;

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * The transport may answer with either `application/json` or an SSE stream
 * (`text/event-stream`). Normalise both to the first JSON-RPC payload found.
 */
function parseTransportBody(contentType: string, body: string): JsonRpcResponse | null {
  if (contentType.includes('text/event-stream')) {
    for (const line of body.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try {
        return JSON.parse(payload) as JsonRpcResponse;
      } catch {
        // Keep scanning — a stream can carry non-JSON keepalive frames.
      }
    }
    return null;
  }
  try {
    return JSON.parse(body) as JsonRpcResponse;
  } catch {
    return null;
  }
}

export class IndMoneyMcpError extends Error {}

/** Thrown when there is no stored connection — callers should surface a
 *  "connect INDmoney" prompt rather than treating this as a failure. */
export class NotConnectedError extends IndMoneyMcpError {
  constructor() {
    super('INDmoney is not connected');
  }
}

interface McpSession {
  token: string;
  sessionId: string | null;
}

async function rpc(
  session: McpSession,
  method: string,
  params: Record<string, unknown> | undefined,
  id: number | null,
): Promise<{ response: JsonRpcResponse | null; sessionId: string | null }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${session.token}`,
    'MCP-Protocol-Version': PROTOCOL_VERSION,
  };
  if (session.sessionId) headers['Mcp-Session-Id'] = session.sessionId;

  const body: Record<string, unknown> = { jsonrpc: '2.0', method };
  if (params) body.params = params;
  if (id !== null) body.id = id;

  const res = await fetch(IND_MCP, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: AbortSignal.timeout(MCP_TIMEOUT_MS),
  });

  const returnedSession = res.headers.get('mcp-session-id') || session.sessionId;

  // A notification legitimately returns 202 with no body.
  if (res.status === 202) return { response: null, sessionId: returnedSession };

  if (!res.ok) {
    throw new IndMoneyMcpError(`INDmoney MCP ${method} returned ${res.status}`);
  }

  const text = await res.text();
  const parsed = parseTransportBody(res.headers.get('content-type') || '', text);
  if (parsed?.error) {
    throw new IndMoneyMcpError(`INDmoney MCP ${method}: ${parsed.error.message}`);
  }
  return { response: parsed, sessionId: returnedSession };
}

/** Performs the initialize handshake and returns a ready session. */
async function openSession(): Promise<McpSession> {
  const token = await getValidAccessToken();
  if (!token) throw new NotConnectedError();

  const session: McpSession = { token, sessionId: null };

  const init = await rpc(
    session,
    'initialize',
    {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'dutta-family-dashboard', version: '1.0.0' },
    },
    1,
  );
  session.sessionId = init.sessionId;

  // Required by the spec before any other request.
  await rpc(session, 'notifications/initialized', undefined, null);

  return session;
}

export interface McpTool {
  name: string;
  description?: string;
}

export async function listTools(): Promise<McpTool[]> {
  const session = await openSession();
  const { response } = await rpc(session, 'tools/list', {}, 2);
  const result = response?.result as { tools?: McpTool[] } | undefined;
  return result?.tools ?? [];
}

/**
 * Calls one tool and returns its raw result. MCP wraps tool output in a
 * `content` array; when the payload is JSON-in-text we unwrap it, otherwise
 * the structured content is returned as-is.
 */
export async function callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const session = await openSession();
  const { response } = await rpc(session, 'tools/call', { name, arguments: args }, 3);
  const result = response?.result as
    | { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown; isError?: boolean }
    | undefined;

  if (!result) return null;
  if (result.isError) {
    const msg = result.content?.map((c) => c.text).filter(Boolean).join(' ') || 'tool reported an error';
    throw new IndMoneyMcpError(`INDmoney MCP tool ${name}: ${msg}`);
  }

  if (result.structuredContent !== undefined) return unwrapDoubleEncoded(result.structuredContent);

  const text = result.content?.find((c) => c.type === 'text')?.text;
  if (!text) return result.content ?? null;
  try {
    return unwrapDoubleEncoded(JSON.parse(text));
  } catch {
    return text;
  }
}

/**
 * 🔴 INDmoney DOUBLE-ENCODES its tool output.
 *
 * `structuredContent` is not the payload — it is `{ result: "<JSON string>" }`,
 * with the real object serialised inside. Returning it unwrapped left every
 * caller walking an object whose only value is a string, so the holdings
 * scanner found zero rows and `import-indmoney` reported
 * "INDmoney returned no mutual-fund holdings. It may not expose them for this
 * account." — a confident, wrong message, while the same account returned 18
 * rows to a script that did this extra parse.
 *
 * Deliberately narrow: only a lone `result` property holding a JSON string is
 * unwrapped. Anything else is passed through untouched, so a future payload
 * that legitimately has a `result` field is not mangled.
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
