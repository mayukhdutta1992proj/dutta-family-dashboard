// src/app/api/investments/holdings/route.ts
// The holdings ledger — the app's own consolidated statement.
//
// GET            — ledger + live values + coverage report
// POST {rows}    — MERGE rows in (never replace; absence never deletes)
// DELETE ?key=   — remove ONE holding, explicitly, by key
//
// 🔒 Records only. No order, transfer or payment path. See CLAUDE.md rule 23.

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb, withFirestoreRetry } from '@/lib/firebaseAdmin';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import { Holding, IncomingHolding, TaxLot, coverageReport, currentValue, holdingKey, isValidHoldingKey, isValidIsin, mergeLedger, portfolioValue, splitValueChange } from '@/lib/investments/holdings';
import { fetchNavSnapshot, navMap } from '@/lib/investments/navFeed';
import {
  loadFixedIncomeEntries,
  loadPreviousValueSnapshot,
  recordValueSnapshot,
} from '@/lib/investments/investmentStore';
import { summarise as summariseFixedIncome } from '@/lib/investments/fixedIncome';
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

async function loadLedger(): Promise<Holding[]> {
  const db = getAdminDb();
  const snap = await withFirestoreRetry(() => db.collection(COLLECTION).get());
  return snap.docs.map((d) => d.data() as Holding);
}

/** Firestore doc ids can't contain '/', and a key is `folio|ISIN`. */
function docId(key: string): string {
  return key.replace(/\//g, '_');
}

async function saveLedger(holdings: Holding[]): Promise<void> {
  const db = getAdminDb();
  const batch = db.batch();
  for (const h of holdings) {
    batch.set(db.collection(COLLECTION).doc(docId(h.key)), h);
  }
  await withFirestoreRetry(() => batch.commit());
    // The ledger changed — drop the shared read cache (investmentStore).
    invalidateHoldingsLedger();
}

export async function GET(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  let ledger: Holding[] = [];
  let ledgerError: string | null = null;
  try {
    ledger = await loadLedger();
  } catch {
    ledgerError = 'Could not load your holdings right now.';
  }

  // NAVs are fetched separately and are allowed to fail: a ledger with no
  // live prices is still useful (units, lots, coverage), whereas a guessed
  // price would violate the never-guess rule.
  let navs: Record<string, number> = {};
  let navSource: string | null = null;
  let navAsOf: string | null = null;
  let navError: string | null = null;
  try {
    const snap = await fetchNavSnapshot();
    navs = navMap(snap);
    navSource = snap.source;
    navAsOf = Object.values(snap.byIsin)[0]?.asOf ?? null;
  } catch (err) {
    navError = err instanceof Error ? err.message : 'Could not fetch NAVs.';
  }

  const valued = portfolioValue(ledger, navs);

  // ── The three sleeves, kept SEPARATE ────────────────────────────────────
  // Indian mutual funds, US stocks/ETFs and fixed income are independent
  // records: they live in different collections, are valued by different
  // sources (AMFI NAV / INDmoney price / compounded contributions), and
  // nothing in one can move a figure in another. Only the grand total
  // combines them. Split here rather than in the page so a single place owns
  // the arithmetic — the same reason withRunningBalance() moved server-side.
  // Indian EQUITIES are their own sleeve, not part of the mutual-fund figure.
  // `form !== 'US'` previously swept them in, which would have silently grown
  // the MF total the moment HDFC Sky stocks were imported.
  const priced = ledger.map((h) => ({ h, value: currentValue(h, navs) ?? 0 }));
  const isEquity = (h: Holding) => h.form === 'EQUITY';
  const isSgb = (h: Holding) => h.form === 'SGB';
  const isUs = (h: Holding) => h.form === 'US';
  const isMf = (h: Holding) => !isEquity(h) && !isUs(h) && !isSgb(h);

  const indiaMfInr = priced.filter((x) => isMf(x.h)).reduce((s2, x) => s2 + x.value, 0);
  const indiaEquityInr = priced.filter((x) => isEquity(x.h)).reduce((s2, x) => s2 + x.value, 0);
  const sgbInr = priced.filter((x) => isSgb(x.h)).reduce((s2, x) => s2 + x.value, 0);
  const usInr = priced.filter((x) => isUs(x.h)).reduce((s2, x) => s2 + x.value, 0);
  const indiaMfCount = ledger.filter(isMf).length;
  const indiaEquityCount = ledger.filter(isEquity).length;
  const sgbCount = ledger.filter(isSgb).length;
  const usCount = ledger.filter(isUs).length;

  // Fixed income is allowed to fail without taking the page down — but the
  // grand total must then say it is INCOMPLETE rather than silently reporting
  // a smaller portfolio than the user actually has.
  let fixedIncomeInr: number | null = null;
  let fixedIncomeError: string | null = null;
  try {
    fixedIncomeInr = summariseFixedIncome(await loadFixedIncomeEntries()).balance;
  } catch {
    fixedIncomeError = 'Could not read the fixed-income sleeve, so it is not included in the total.';
  }

  // ── Change since the last recorded mark ────────────────────────────────
  // Nothing in AMFI's bulk file or INDmoney's payload carries yesterday's
  // price, so the app keeps its own daily mark. The baseline is the most
  // recent one BEFORE today — not "yesterday", because a day the app was not
  // opened has no mark and inventing one would be a guessed price. Its real
  // date is returned so the page can say what it is comparing against.
  const today = new Date().toISOString().slice(0, 10);
  const todaysValues: Record<string, number> = {};
  const todaysUnits: Record<string, number> = {};
  for (const { h, value } of priced) {
    todaysValues[h.key] = value;
    todaysUnits[h.key] = h.units?.value ?? 0;
  }

  const previous = await loadPreviousValueSnapshot(today);
  void recordValueSnapshot(today, todaysValues, todaysUnits, valued.total);

  return NextResponse.json({
    changeSince: previous?.date ?? null,
    holdings: ledger.map((h) => {
      // Date span of the acquisition history, computed here so the page never
      // has to reduce over every lot on every render.
      const dates = h.lots.map((l) => l.acquiredOn).sort();
      const value = currentValue(h, navs);
      // Null unless BOTH ends are real: no baseline, a holding absent from it
      // (bought since), or an unpriced holding all mean "not comparable" — and
      // that must render as no change, never as a change of zero.
      const before = previous?.values?.[h.key];
      const unitsBefore = previous?.units?.[h.key];
      const comparable = value !== null && typeof before === 'number' && before > 0;

      // 🔴 SPLIT PERFORMANCE FROM CONTRIBUTIONS. A bare value delta reports a
      // sync's new money as a gain — see splitValueChange(). Marks written
      // before `units` existed cannot be split, so they report nothing rather
      // than guessing: a missing unit count read as 0 would call an entire
      // holding newly bought.
      const splittable = comparable && typeof unitsBefore === 'number';
      const change = splittable
        ? splitValueChange({
            valueBefore: before as number,
            unitsBefore: unitsBefore as number,
            valueNow: value as number,
            unitsNow: h.units?.value ?? 0,
          })
        : null;

      return {
        ...h,
        currentValueInr: value,
        priceChangeInr: change?.priceChangeInr ?? null,
        priceChangePct: change?.priceChangePct ?? null,
        newMoneyInr: change?.newMoneyInr ?? null,
        lotRange: dates.length ? `${dates[0]} → ${dates[dates.length - 1]}` : null,
      };
    }),
    coverage: coverageReport(ledger),
    portfolio: {
      // Explicitly DERIVED — units × NAV, never a file-stated value.
      indiaMfInr,
      indiaMfCount,
      indiaEquityInr,
      indiaEquityCount,
      sgbInr,
      sgbCount,
      usInr,
      usCount,
      fixedIncomeInr,
      fixedIncomeError,
      /** Market holdings only (MF + US). Unchanged meaning from before. */
      marketInr: valued.total,
      /** All three sleeves. The only figure that moves when any one changes. */
      totalInr: valued.total + (fixedIncomeInr ?? 0),
      /** True when a sleeve could not be read, so the total understates. */
      totalIsPartial: fixedIncomeInr === null,
      valuedCount: valued.valued,
      unvaluedSchemes: valued.unvalued,
      kind: 'derived' as const,
    },
    nav: { source: navSource, asOf: navAsOf, error: navError },
    ledgerError,
  });
}

export async function POST(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const rows = (body as { rows?: unknown }).rows;
  if (!Array.isArray(rows) || rows.length === 0) {
    return NextResponse.json({ error: 'rows must be a non-empty array.' }, { status: 400 });
  }

  // Validate before touching the ledger — a partial merge of half-valid rows
  // would be worse than rejecting the batch.
  const incoming: IncomingHolding[] = [];
  for (const [i, raw] of rows.entries()) {
    const r = raw as Record<string, unknown>;
    const isin = String(r.isin ?? '').trim().toUpperCase();
    // Accepts a real ISIN or a documented synthetic key. US holdings have no
    // ISIN (INDmoney gives none) and neither does HDFC's demat CSV, so a
    // strict ISIN-only check would silently exclude an entire sleeve.
    if (!isValidHoldingKey(isin)) {
      return NextResponse.json(
        { error: `Row ${i + 1}: "${isin}" is not a valid ISIN or recognised key.` },
        { status: 400 },
      );
    }
    const units = Number(r.units);
    if (!Number.isFinite(units) || units < 0) {
      return NextResponse.json({ error: `Row ${i + 1}: units must be a non-negative number.` }, { status: 400 });
    }
    const schemeName = String(r.schemeName ?? '').trim();
    if (!schemeName) {
      return NextResponse.json({ error: `Row ${i + 1}: schemeName is required.` }, { status: 400 });
    }
    const asOf = String(r.asOf ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      return NextResponse.json({ error: `Row ${i + 1}: asOf must be YYYY-MM-DD.` }, { status: 400 });
    }

    const costBasisRaw = r.costBasis;
    const costBasis =
      costBasisRaw === undefined || costBasisRaw === null || costBasisRaw === ''
        ? null
        : Number(costBasisRaw);
    if (costBasis !== null && (!Number.isFinite(costBasis) || costBasis < 0)) {
      return NextResponse.json({ error: `Row ${i + 1}: costBasis must be a non-negative number.` }, { status: 400 });
    }

    // Lots are accepted so a CAS import can supply acquisition dates — the
    // one field nothing else provides. Validated element by element: a bad
    // date or unit count here would silently corrupt every future tax figure.
    const rawLots = Array.isArray(r.lots) ? (r.lots as Record<string, unknown>[]) : [];
    const lots: TaxLot[] = [];
    for (const l of rawLots) {
      const acquiredOn = typeof l.acquiredOn === 'string' ? l.acquiredOn : '';
      const lotUnits = Number(l.units);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(acquiredOn) || !Number.isFinite(lotUnits)) {
        return NextResponse.json(
          { error: `Row ${i + 1}: every lot needs an ISO date and a numeric unit count.` },
          { status: 400 },
        );
      }
      const nav = Number(l.navAtPurchase);
      const amt = Number(l.amountInr);
      lots.push({
        acquiredOn,
        units: lotUnits,
        navAtPurchase: Number.isFinite(nav) ? nav : null,
        amountInr: Number.isFinite(amt) ? amt : null,
        source: (r.source as IncomingHolding['source']) ?? 'manual',
      });
    }

    // Required for anything AMFI does not publish — equities and US stocks.
    // Omitting it left 17 imported HDFC holdings valued at zero: currentValue()
    // finds no NAV for an INE ISIN and has nothing to fall back on.
    const priceRaw = r.lastPrice;
    const lastPrice =
      priceRaw === undefined || priceRaw === null || priceRaw === '' ? null : Number(priceRaw);
    if (lastPrice !== null && (!Number.isFinite(lastPrice) || lastPrice < 0)) {
      return NextResponse.json({ error: `Row ${i + 1}: lastPrice must be a non-negative number.` }, { status: 400 });
    }

    incoming.push({
      folioNo: r.folioNo ? String(r.folioNo).trim() : null,
      isin,
      schemeName,
      form: (r.form as IncomingHolding['form']) ?? 'SOA',
      units,
      costBasis,
      lastPrice,
      lots: lots.length ? lots : undefined,
      source: (r.source as IncomingHolding['source']) ?? 'manual',
      asOf,
    });
  }

  try {
    const existing = await loadLedger();
    // MERGE, never replace — holdings absent from `incoming` are untouched.
    const merged = mergeLedger(existing, incoming);
    // Only write back the rows this merge could have changed.
    const touched = new Set(incoming.map((r) => holdingKey(r.isin)));
    await saveLedger(merged.filter((h) => touched.has(h.key)));

    return NextResponse.json({
      merged: incoming.length,
      total: merged.length,
      coverage: coverageReport(merged),
    });
  } catch {
    return NextResponse.json({ error: 'Could not save your holdings — please try again.' }, { status: 502 });
  }
}

export async function DELETE(request: NextRequest) {
  const denied = await guard(request);
  if (denied) return denied;

  const key = request.nextUrl.searchParams.get('key');
  if (!key) return NextResponse.json({ error: 'Missing key.' }, { status: 400 });

  try {
    const db = getAdminDb();
    await withFirestoreRetry(() => db.collection(COLLECTION).doc(docId(key)).delete());
    invalidateHoldingsLedger();
    return NextResponse.json({ deleted: key });
  } catch {
    return NextResponse.json({ error: 'Could not remove the holding — please try again.' }, { status: 502 });
  }
}
