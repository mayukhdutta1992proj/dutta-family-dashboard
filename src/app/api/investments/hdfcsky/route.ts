// src/app/api/investments/hdfcsky/route.ts
// HDFC Sky — Indian stock holdings.
//
// POST {action:'login'}                 → opens a session, returns the sign-in URL
// POST {action:'import', sessionId}     → reads holdings and merges them
//
// 🔴 THE SESSION IS NEVER STORED. It is returned to the browser, held in React
// state for one sync, and passed back per request. Nothing here writes it to
// Firestore, a cookie or a log — see hdfcSkyMcp.ts for why HDFC Sky is treated
// differently from INDmoney (no declared scope; the session comes from the
// trading API and the MCP itself performs writes). CLAUDE.md rule 23.
//
// 🔒 Read-only use: only `fetchHoldings` is ever called. `createPriceAlert`
// and anything else that writes to the account is deliberately never invoked.

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb, withFirestoreRetry } from '@/lib/firebaseAdmin';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import { HdfcSkyError, HdfcSkyNeedsLoginError, beginLogin, callTool } from '@/lib/investments/hdfcSkyMcp';
import { Holding, IncomingHolding, holdingKey, isValidIsin, mergeLedger } from '@/lib/investments/holdings';
import { invalidateHoldingsLedger } from '@/lib/investments/investmentStore';

const COLLECTION = 'investment_holdings';

async function guard(request: NextRequest) {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }
  return null;
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v.replace(/[^0-9.\-]/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function pick(o: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return undefined;
}

interface RawStock {
  name: string;
  symbol: string | null;
  isin: string | null;
  qty: number;
  lastPrice: number | null;
  valueInr: number | null;
}

/**
 * Walks an unknown payload for stock rows.
 *
 * Shape-tolerant on purpose: HDFC Sky's response has never been seen signed
 * in, and GUESSING FIELD NAMES is precisely what made the US importer return
 * 0 of 6 holdings (§40.3). Field names are searched for wherever they appear
 * rather than assumed to sit at a fixed path, and whatever cannot be read is
 * reported instead of silently dropped.
 */
export function extractStocks(raw: unknown): RawStock[] {
  const out: RawStock[] = [];

  const visit = (node: unknown, depth = 0): void => {
    if (!node || depth > 7) return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    const o = node as Record<string, unknown>;

    const nameRaw = pick(o, ['tradingSymbol', 'trading_symbol', 'symbol', 'scripName', 'scrip_name', 'name', 'displayName', 'companyName']);
    const qty = num(pick(o, ['quantity', 'qty', 'totalQty', 'total_qty', 'freeQty', 'free_qty', 'availableQty', 'holdingQty', 'netQty']));

    if (typeof nameRaw === 'string' && nameRaw.trim() && qty !== null && qty > 0) {
      const isinRaw = pick(o, ['isin', 'ISIN', 'isinCode', 'isin_code']);
      const symRaw = pick(o, ['tradingSymbol', 'trading_symbol', 'symbol', 'scripCode']);
      out.push({
        name: String(nameRaw).trim(),
        symbol: typeof symRaw === 'string' ? symRaw.trim() : null,
        isin: typeof isinRaw === 'string' && isValidIsin(isinRaw) ? isinRaw.trim().toUpperCase() : null,
        qty,
        lastPrice: num(pick(o, ['ltp', 'lastPrice', 'last_price', 'closePrice', 'currentPrice', 'marketPrice'])),
        valueInr: num(pick(o, ['marketValue', 'market_value', 'currentValue', 'value', 'stockValue', 'holdingValue'])),
      });
      return;
    }
    for (const v of Object.values(o)) visit(v, depth + 1);
  };

  visit(raw);
  return out;
}

export async function POST(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  let body: { action?: string; sessionId?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Expected a JSON body.' }, { status: 400 });
  }

  // ── Open a session and hand back the sign-in link ──
  if (body.action === 'login') {
    try {
      const { sessionId, loginUrl } = await beginLogin();
      return NextResponse.json({ sessionId, loginUrl });
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof HdfcSkyError ? err.message : 'Could not reach HDFC Sky just now.' },
        { status: 502 },
      );
    }
  }

  if (body.action !== 'import') {
    return NextResponse.json({ error: "action must be 'login' or 'import'." }, { status: 400 });
  }
  if (!body.sessionId) {
    return NextResponse.json({ error: 'No HDFC Sky session — sign in first.' }, { status: 400 });
  }

  // ── Read holdings on the caller's session ──
  let raw: unknown;
  try {
    raw = await callTool(body.sessionId, 'fetchHoldings', {});
  } catch (err) {
    if (err instanceof HdfcSkyNeedsLoginError) {
      return NextResponse.json({ needsLogin: true, error: 'The HDFC Sky sign-in has not completed, or has expired.' }, { status: 409 });
    }
    return NextResponse.json(
      { error: err instanceof HdfcSkyError ? err.message : 'Could not read holdings from HDFC Sky.' },
      { status: 502 },
    );
  }

  const stocks = extractStocks(raw);
  if (stocks.length === 0) {
    // Says what happened; does NOT assert the account is empty. A parse miss
    // reported as "you hold nothing" is the §39 mistake.
    return NextResponse.json({
      imported: 0,
      found: 0,
      message: 'HDFC Sky returned no rows this import could read. Nothing was changed.',
      shape: Object.keys((raw ?? {}) as Record<string, unknown>).slice(0, 12),
    });
  }

  let ledger: Holding[] = [];
  try {
    const db = getAdminDb();
    const snap = await withFirestoreRetry(() => db.collection(COLLECTION).get());
    ledger = snap.docs.map((d) => d.data() as Holding);
  } catch {
    return NextResponse.json({ error: 'Could not read your existing holdings, so nothing was imported.' }, { status: 502 });
  }

  const asOf = new Date().toISOString().slice(0, 10);
  const incoming: IncomingHolding[] = [];
  const needsReview: { name: string; qty: number; reason: string }[] = [];

  for (const s of stocks) {
    // An Indian equity has a real ISIN. Without one there is no stable key —
    // a trading symbol is renamed on corporate actions — so the row is
    // reported rather than keyed on something that will drift.
    const key = s.isin ?? (s.symbol ? `NSE:${s.symbol.toUpperCase()}` : null);
    if (!key) {
      needsReview.push({ name: s.name, qty: s.qty, reason: 'No ISIN or trading symbol, so this row cannot be keyed.' });
      continue;
    }

    // Price, not value: value stays DERIVED as units × price (holdings.ts
    // rule 2). AMFI covers mutual funds only, so equities carry lastPrice the
    // way US holdings do.
    const price = s.lastPrice ?? (s.valueInr !== null && s.qty > 0 ? s.valueInr / s.qty : null);
    if (price === null) {
      needsReview.push({ name: s.name, qty: s.qty, reason: 'No price or value returned, so this holding could not be valued.' });
      continue;
    }

    incoming.push({
      isin: key,
      schemeName: s.name,
      form: 'EQUITY',
      units: s.qty,
      lastPrice: price,
      source: 'manual', // read live from the broker, not from a registrar document
      asOf,
    });
  }

  try {
    const db = getAdminDb();
    const merged = mergeLedger(ledger, incoming);
    const touched = new Set(incoming.map((r) => holdingKey(r.isin)));
    const batch = db.batch();
    for (const h of merged.filter((x) => touched.has(x.key))) {
      batch.set(db.collection(COLLECTION).doc(h.key.replace(/\//g, '_')), h);
    }
    await withFirestoreRetry(() => batch.commit());
    // The ledger changed — drop the shared read cache (investmentStore).
    invalidateHoldingsLedger();

    return NextResponse.json({
      found: stocks.length,
      imported: incoming.length,
      needsReview,
      total: merged.length,
      note: 'HDFC Sky carries no acquisition dates, so this records units and value only — tax and lock-in still need a CAS.',
    });
  } catch {
    return NextResponse.json({ error: 'Read the holdings but could not save them — please try again.' }, { status: 502 });
  }
}
