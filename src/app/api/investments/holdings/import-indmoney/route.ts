// src/app/api/investments/holdings/import-indmoney/route.ts
// Imports mutual-fund holdings from the INDmoney MCP into the ledger.
//
// POST — fetch, resolve ISINs, merge. Returns a per-row report.
//
// ── Two things this route refuses to do ──────────────────────────────────
//
//   1. It never merges an UNVERIFIED row. INDmoney's MF payload carries no
//      ISIN, so every row arrives as a scheme name — and name matching alone
//      is measurably unsafe (13/15 against this user's real portfolio, with
//      both misses at 100% confidence pointing at the wrong fund). Anything
//      that fails the `units × NAV` cross-check comes back as `needsReview`
//      for a human, never silently written.
//
//   1b. It never invents a folio. INDmoney cannot tell one folio from another,
//      so rows are imported at SCHEME level and folio detail is left to CAS.
//      See the long note beside the resolution loop.
//
//   2. It never deletes. A fund absent from INDmoney's response was not sold
//      — INDmoney simply may not cover it. mergeLedger() has no removal path
//      by design (holdings.ts rule 1).
//
// ⚠️ INDmoney carries NO acquisition dates and is not lot-level. This keeps
// units and value current between statement uploads; it does NOT enable tax
// or ELSS lock-in. CAS remains the only source for those.
//
// 🔒 Read-only import. No order, transfer or payment path. See rule 23.

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb, withFirestoreRetry } from '@/lib/firebaseAdmin';
import { isInvestmentsAccessRequest } from '@/lib/authGuard';
import { NotConnectedError, callTool } from '@/lib/investments/indmoneyMcp';
import { Holding, IncomingHolding, findRekeyedTwin, holdingKey, isValidIsin, mergeLedger } from '@/lib/investments/holdings';
import { fetchNavSnapshot, resolveIsinSafely } from '@/lib/investments/navFeed';
import { computeIndmoneySignal } from '@/lib/investments/indmoneySignal';
import { saveSyncRecord } from '@/lib/investments/investmentStore';
import { invalidateHoldingsLedger } from '@/lib/investments/investmentStore';

/**
 * Records the outcome of every import attempt so the status light survives a
 * reload, and returns the signal to render. Never throws: a status write that
 * fails must not turn a successful import into an error.
 */
async function recordSync(r: {
  ok: boolean; found: number; imported: number; schemes: number; needsReview: number; error?: string | null;
}) {
  const rec = { at: Date.now(), ...r, error: r.error ?? null };
  try {
    await saveSyncRecord(rec);
  } catch {
    // Best effort — see above.
  }
  return computeIndmoneySignal({ configured: true, connected: true, lastSync: rec });
}

const COLLECTION = 'investment_holdings';

/**
 * Confirmed against the live MCP on 2026-08-29. `asset_type` is a strict
 * enum — the server rejects anything else with a validation error:
 *   IND_STOCK | MF | US_STOCK | BOND | EPF | NPS | SA | FD | CRYPTO |
 *   INSURANCE | VEHICLE | RE | RD | AIF | PMS | PPF
 * It is **MF**, not MUTUAL_FUNDS. (And US_STOCK, not US_STOCKS — the same
 * mistake silently broke the US route.)
 */
const MF_ATTEMPTS: { tool: string; args: Record<string, unknown> }[] = [
  { tool: 'networth_holdings', args: { asset_type: 'MF' } },
];

interface RawRow {
  schemeName: string;
  units: number;
  isin: string | null;
  folioNo: string | null;
  statedValueInr: number | null;
  costBasisInr: number | null;
  /** INDmoney's per-instrument id. The only stable handle on a US holding. */
  investmentCode: string | null;
  /** Live unit price. AMFI covers Indian MFs; nothing free covers US stocks. */
  unitPrice: number | null;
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

/**
 * Walks an unknown payload for anything that looks like a fund holding.
 * Deliberately shape-tolerant: the real response has never been seen, so it
 * looks for the fields it needs anywhere in the tree rather than assuming a
 * layout that may not exist.
 */
function extractRows(raw: unknown): RawRow[] {
  const out: RawRow[] = [];

  const visit = (node: unknown, depth = 0): void => {
    if (!node || depth > 7) return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    const o = node as Record<string, unknown>;

    // Field names confirmed from the live payload: `investment` is the
    // scheme name, `total_units` the holding, `market_value` the value,
    // `invested_amount` the cost basis. There is NO isin and NO folio_no.
    const name = pick(o, ['investment', 'scheme_name', 'schemeName', 'fund_name', 'fundName', 'name']);
    const units = num(pick(o, ['total_units', 'units', 'quantity', 'balance_units']));

    if (typeof name === 'string' && name.trim() && units !== null && units > 0) {
      const isinRaw = pick(o, ['isin', 'ISIN', 'isin_code', 'isinCode']);
      const isin = typeof isinRaw === 'string' && isValidIsin(isinRaw) ? isinRaw.trim().toUpperCase() : null;
      const folioRaw = pick(o, ['folio_no', 'folioNo', 'folio', 'folio_number', 'folioNumber']);
      out.push({
        schemeName: name.trim(),
        units,
        isin,
        folioNo: folioRaw !== undefined ? String(folioRaw).trim() : null,
        statedValueInr: num(pick(o, ['market_value', 'current_value', 'currentValue', 'marketValue', 'value'])),
        costBasisInr: num(pick(o, ['invested_amount', 'invested_value', 'investedAmount'])),
        investmentCode:
          o.investment_code !== undefined && o.investment_code !== null
            ? String(o.investment_code).trim()
            : null,
        unitPrice: num(pick(o, ['unit_price', 'unitPrice', 'nav', 'price'])),
      });
      return;
    }
    for (const v of Object.values(o)) visit(v, depth + 1);
  };

  visit(raw);
  return out;
}

export async function POST(request: NextRequest) {
  if (!(await isInvestmentsAccessRequest(request))) {
    return NextResponse.json(
      { error: 'Investment Horizon access is required. Ask the Admin to grant it in Access Control.' },
      { status: 403 },
    );
  }

  // ── 1. Pull whatever INDmoney will give us ──
  let rows: RawRow[] = [];
  const attempts: { tool: string; args: string; result: string }[] = [];
  let notConnected = false;

  for (const a of MF_ATTEMPTS) {
    try {
      const raw = await callTool(a.tool, a.args);
      const found = extractRows(raw);
      attempts.push({ tool: a.tool, args: JSON.stringify(a.args), result: `${found.length} row(s)` });
      if (found.length > 0) {
        rows = found;
        break;
      }
    } catch (err) {
      if (err instanceof NotConnectedError) {
        notConnected = true;
        break;
      }
      attempts.push({
        tool: a.tool,
        args: JSON.stringify(a.args),
        result: err instanceof Error ? err.message : 'failed',
      });
    }
  }

  if (notConnected) {
    return NextResponse.json(
      { connected: false, error: 'INDmoney is not connected. Connect it from the Investment Horizon page first.' },
      { status: 409 },
    );
  }
  // NOTE: zero mutual-fund rows is NOT an early return any more. It used to be,
  // and once the US pass was added below that would have made a quiet MF result
  // silently skip US holdings too — coupling two independent sleeves through a
  // control-flow shortcut. Each sleeve now fails on its own.
  //
  // The message here also no longer claims INDmoney lacks the data. It said
  // exactly that for weeks while the account held 18 funds — the real cause was
  // a double-encoded payload the client failed to unwrap. Zero rows has several
  // possible causes and the app should not assert which one.

  // ── 2. Resolve each row to an ISIN, and PROVE it ──
  let snapshot;
  try {
    snapshot = await fetchNavSnapshot();
  } catch {
    return NextResponse.json(
      { connected: true, error: 'Could not fetch AMFI NAVs, so ISINs could not be verified. Nothing was imported.' },
      { status: 502 },
    );
  }

  // The ledger is needed DURING resolution, not just at merge time — see the
  // folio problem below.
  let ledger: Holding[] = [];
  try {
    const db = getAdminDb();
    const snap = await withFirestoreRetry(() => db.collection(COLLECTION).get());
    ledger = snap.docs.map((d) => d.data() as Holding);
  } catch {
    return NextResponse.json(
      { connected: true, error: 'Could not read your existing holdings, so nothing was imported.' },
      { status: 502 },
    );
  }

  const asOf = new Date().toISOString().slice(0, 10);
  const incoming: IncomingHolding[] = [];
  const needsReview: { schemeName: string; units: number; reason: string; suggestedIsin?: string }[] = [];

  /**
   * 🔴 INDmoney cannot identify folios, and this route no longer tries.
   *
   * Its MF payload returns one row PER FOLIO, unlabelled — and nothing in it
   * says which folio. All 14 fields were enumerated against the live payload
   * on 2026-08-29: every one is either shared across a folio pair
   * (`investment_code` is per SCHEME, `broker` repeats, `unit_price` is
   * identical) or a measurement that moves with every SIP (`total_units`,
   * `invested_amount`, `market_value`, `total_pnl`, `holding_percent`). Row
   * order is randomised on every fetch, so position is not a key either, and
   * `mf_sips` comes back empty with no folio field.
   *
   * An earlier version assigned folios by matching INDmoney's units against
   * the ledger's. That was wrong in principle — units are a MEASUREMENT, not
   * an identifier; they change with every instalment, and two folios of one
   * scheme can converge or cross. (An even earlier version simply REFUSED
   * every multi-folio scheme, on the false premise that INDmoney aggregates
   * them, and silently skipped 6 of 18 rows while reporting success.)
   *
   * The ledger now keys on ISIN (holdings.ts rule 3), so the fix is to stop
   * guessing entirely: rows are pushed WITHOUT a folio and `mergeLedger()`
   * sums them per scheme. 202.16 + 779.29 = 981.45 units of HDFC Mid Cap —
   * exact, and requiring no identification of anything. Folio-level truth
   * comes from CAS, which has real folio numbers; where the two disagree the
   * scheme is flagged `folio_units_stale` rather than reconciled by guess.
   */

  for (const r of rows) {
    if (r.isin) {
      // An ISIN supplied by the source is trusted only if AMFI knows it.
      if (snapshot.byIsin[r.isin]) {
        incoming.push({
          // No folio, deliberately — INDmoney is not a folio-capable source
          // (holdings.ts rule 6). mergeLedger() sums these per scheme.
          isin: r.isin,
          schemeName: r.schemeName,
          form: 'SOA',
          units: r.units,
          costBasis: r.costBasisInr,
          source: 'indmoney',
          asOf,
        });
        continue;
      }
      needsReview.push({
        schemeName: r.schemeName,
        units: r.units,
        reason: `INDmoney supplied ISIN ${r.isin}, but AMFI has no NAV for it.`,
      });
      continue;
    }

    // ── Anchor on the existing ledger FIRST ──
    // An ISIN already in the ledger was proven when it was written, so it is
    // better evidence than a fresh name search. This matters for funds an AMC
    // has renamed: "ICICI Prudential Equity & Debt" became "Aggressive Hybrid",
    // so the correct scheme can NEVER win on name similarity and the row came
    // back as needsReview on every single import — meaning its units silently
    // stopped refreshing. Matching on the NAV proves identity without the name.
    const anchor =
      r.statedValueInr && r.statedValueInr > 0
        ? ledger
            .map((h) => ({ h, nav: snapshot.byIsin[h.isin]?.nav }))
            .filter((x): x is { h: Holding; nav: number } => typeof x.nav === 'number' && x.nav > 0)
            .map((x) => ({
              ...x,
              dev: (Math.abs(x.nav * r.units - r.statedValueInr!) / r.statedValueInr!) * 100,
            }))
            .filter((x) => x.dev <= 1.5)
            .sort((a, b) => a.dev - b.dev)[0]
        : undefined;

    if (anchor) {
      incoming.push({
        isin: anchor.h.isin,
        schemeName: r.schemeName,
        form: 'SOA',
        units: r.units,
        costBasis: r.costBasisInr,
        source: 'indmoney',
        asOf,
      });
      continue;
    }

    const res = resolveIsinSafely({
      schemeName: r.schemeName,
      snapshot,
      units: r.units,
      statedValueInr: r.statedValueInr,
    });

    if (res.verified && res.match) {
      incoming.push({
        isin: res.match.isin,
        schemeName: r.schemeName,
        form: 'SOA',
        units: r.units,
        costBasis: r.costBasisInr,
        source: 'indmoney',
        asOf,
      });
    } else {
      needsReview.push({
        schemeName: r.schemeName,
        units: r.units,
        reason: res.reason,
        suggestedIsin: res.match?.isin,
      });
    }
  }

  // ── 2b. US stocks and ETFs ──
  //
  // These belong in the LEDGER, on the Holdings page, like everything else the
  // user owns. Until now they were fetched only by the allocation route and
  // rendered on /investments, so the Holdings page showed 15 Indian MFs and
  // zero US positions — the user's whole portfolio was split across two pages
  // by accident of plumbing. /investments is for FRESH money; what you already
  // hold lives here.
  //
  // Two differences from the MF path, both structural:
  //   · No ISIN exists for a US instrument, so the ledger key is a synthetic
  //     `US:<investment_code>` — INDmoney's per-instrument id, which (unlike
  //     the MF case) is unambiguous because US rows are not split by folio.
  //   · No free feed prices US equities, so `unit_price` is carried as the
  //     holding's price and value stays DERIVED as units x price.
  const usReview: typeof needsReview = [];
  try {
    const usRaw = await callTool('networth_holdings', { asset_type: 'US_STOCK' });
    const seenCodes = new Set<string>();
    for (const r of extractRows(usRaw)) {
      if (!r.investmentCode) {
        usReview.push({
          schemeName: r.schemeName,
          units: r.units,
          reason: 'INDmoney returned this US holding with no instrument code, so it cannot be keyed.',
        });
        continue;
      }
      // A repeated code would mean US rows ARE split like MF folios. They are
      // not today — but assert it rather than assume it, because that exact
      // assumption is what went wrong on the mutual-fund side.
      if (seenCodes.has(r.investmentCode)) {
        usReview.push({
          schemeName: r.schemeName,
          units: r.units,
          reason: `Instrument code ${r.investmentCode} appeared twice — US holdings are split in a way this import does not model. Left alone.`,
        });
        continue;
      }
      seenCodes.add(r.investmentCode);

      // 🔴 THE PROVIDER'S CODE CAN CHANGE, AND A CHANGED CODE MUST NOT MINT A
      // SECOND ROW FOR A POSITION ALREADY HELD.
      //
      // `investment_code` was a numeric id until 2026-09-08 and is a ticker
      // since — so `US:118951` became `US:VOO`, the merge saw an unknown key,
      // and every US holding was duplicated with the sleeve counted twice. It
      // had already happened once before and was misdiagnosed as a stray
      // writer; the real cause is that this key is the PROVIDER's identifier
      // and is not stable.
      //
      // Auto-re-keying is deliberately NOT done. Deciding two rows are the same
      // position is exactly the coincidence-matching that has produced wrong
      // answers here before (rules 26, 49), and merging two genuinely different
      // holdings is worse than reporting a duplicate. So this REFUSES the write
      // and names both keys, leaving the existing row untouched and correct.
      const incomingKey = `US:${r.investmentCode}`;
      const twin = findRekeyedTwin({
        incomingKey,
        incomingSchemeName: r.schemeName,
        form: 'US',
        ledger,
      });
      if (twin) {
        usReview.push({
          schemeName: r.schemeName,
          units: r.units,
          reason:
            `INDmoney's instrument code for this holding is now "${r.investmentCode}", but it is already ` +
            `recorded under "${twin.key.replace('US:', '')}". Importing it would create a second copy and ` +
            `double-count the position, so it was left alone — confirm they are the same holding, then ` +
            `remove the old row on this page.`,
        });
        continue;
      }

      incoming.push({
        isin: incomingKey,
        schemeName: r.schemeName,
        form: 'US',
        units: r.units,
        costBasis: r.costBasisInr,
        lastPrice: r.unitPrice,
        source: 'indmoney',
        asOf,
      });
    }
  } catch {
    // A US failure must not take the mutual funds down with it. Same isolation
    // the allocation route already applies in the other direction.
    usReview.push({
      schemeName: 'US stocks and ETFs',
      units: 0,
      reason: 'Could not read US holdings from INDmoney on this run. Indian funds were imported normally.',
    });
  }
  needsReview.push(...usReview);

  // ── 3. Merge only what was proven ──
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

    const signal = await recordSync({
      ok: true,
      found: rows.length,
      imported: incoming.length,
      schemes: touched.size,
      needsReview: needsReview.length,
    });

    return NextResponse.json({
      connected: true,
      found: rows.length + incoming.filter((r) => r.form === 'US').length,
      imported: incoming.length,
      schemes: touched.size,
      usImported: incoming.filter((r) => r.form === 'US').length,
      needsReview,
      signal,
      total: merged.length,
      note: 'INDmoney carries no acquisition dates, so this updates units and value only — tax and ELSS lock-in still require a CAS import.',
    });
  } catch {
    const signal = await recordSync({
      ok: false, found: rows.length, imported: 0, schemes: 0, needsReview: needsReview.length,
      error: 'could not save the resolved holdings',
    });
    return NextResponse.json(
      { connected: true, signal, error: 'Resolved the holdings but could not save them — please try again.' },
      { status: 502 },
    );
  }
}
