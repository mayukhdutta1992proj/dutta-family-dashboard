// scripts/migrate-scheme-level.cjs
// ─────────────────────────────────────────────────────────────────────────────
// Rekeys the holdings ledger from `folio|ISIN` to ISIN (holdings.ts rule 3).
//
//   node scripts/migrate-scheme-level.cjs          # dry run (default)
//   node scripts/migrate-scheme-level.cjs --commit # write
//
// WHY:
// INDmoney returns one MF row per folio with nothing that identifies which
// folio — every field is either shared across a folio pair or a measurement
// that moves with each SIP, and row order is randomised per fetch. The
// previous migration therefore ASSIGNED folios by matching unit counts. Units
// are a measurement, not an identifier; that was wrong in principle even
// though it happened to land correctly on today's data.
//
// Keying on the scheme removes the need to identify anything: the scheme total
// is exact by addition (202.16 + 779.29 = 981.45 units of HDFC Mid Cap).
//
// Folio numbers are NOT discarded — they move into a `folios[]` breakdown
// inside each scheme row, carrying their ORIGINAL Groww/CAS units from the
// pre-INDmoney backup rather than any INDmoney-derived split. Where the folio
// slices no longer sum to the scheme total, the row is flagged
// `folio_units_stale` — an honest signal that a fresh CAS is needed, replacing
// what used to be a silent guess.
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config({ path: '.env.local' });
const fs = require('fs');
const path = require('path');
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

const COLLECTION = 'investment_holdings';
const MCP = 'https://mcp.indmoney.com/mcp';
const PROTO = '2025-06-18';
const AS_OF = new Date().toISOString().slice(0, 10);
const VALUE_TOLERANCE_PCT = 1.5;
const FOLIO_UNITS_TOLERANCE_PCT = 0.5;

function parseBody(ct, b) {
  if ((ct || '').includes('text/event-stream')) {
    for (const l of b.split(/\r?\n/)) {
      if (!l.startsWith('data:')) continue;
      const p = l.slice(5).trim();
      if (p) { try { return JSON.parse(p); } catch {} }
    }
    return null;
  }
  try { return JSON.parse(b); } catch { return null; }
}

async function rpc(token, sid, method, params, id) {
  const h = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
    'MCP-Protocol-Version': PROTO,
  };
  if (sid) h['Mcp-Session-Id'] = sid;
  const b = { jsonrpc: '2.0', method };
  if (params) b.params = params;
  if (id !== null) b.id = id;
  const r = await fetch(MCP, { method: 'POST', headers: h, body: JSON.stringify(b) });
  const s2 = r.headers.get('mcp-session-id') || sid;
  if (r.status === 202) return { data: null, sid: s2 };
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} HTTP ${r.status}`);
  return { data: parseBody(r.headers.get('content-type'), t), sid: s2 };
}

function unwrap(res) {
  let p = res?.structuredContent;
  if (p === undefined) {
    const t = res?.content?.find((x) => x.type === 'text')?.text;
    try { p = JSON.parse(t); } catch { p = t; }
  }
  if (p && typeof p.result === 'string') { try { return JSON.parse(p.result); } catch { return p; } }
  return p;
}

const NOISE = new Set(['fund', 'direct', 'plan', 'growth', 'the', 'of', 'and', 'option', 'scheme', 'regular', 'investment']);
const toks = (s) => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w && !NOISE.has(w));

function rankIsins(name, amfi) {
  const want = toks(name);
  const wantDirect = /\bdirect\b/i.test(name);
  const out = [];
  for (const a of amfi) {
    const l = a.full.toLowerCase();
    if (l.includes('idcw') || !l.includes('growth')) continue;
    if (wantDirect !== l.includes('direct')) continue;
    const have = new Set(toks(a.full));
    let hits = 0;
    for (const w of want) if (have.has(w)) hits += 1;
    if (hits === 0) continue;
    out.push({ ...a, score: hits - Math.abs(have.size - want.length) * 0.15 });
  }
  return out.sort((x, y) => y.score - x.score).slice(0, 40);
}

(async () => {
  const commit = process.argv.includes('--commit');

  const rawKey = process.env.FIREBASE_ADMIN_PRIVATE_KEY || '';
  const db = getFirestore(initializeApp({
    credential: cert({
      projectId: process.env.FIREBASE_ADMIN_PROJECT_ID,
      clientEmail: process.env.FIREBASE_ADMIN_CLIENT_EMAIL,
      privateKey: rawKey.split(String.fromCharCode(92, 110)).join('\n'),
    }),
  }));
  db.settings({ preferRest: true });

  // 1. Folio truth comes from the PRE-INDmoney backup, not from the current
  //    ledger — the current ledger's folio split is exactly the guess being
  //    removed. The backup holds the original Groww/CAS units per folio.
  const dir = path.join(process.cwd(), 'backups');
  const backups = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.startsWith('holdings-before-indmoney-')).sort()
    : [];
  if (backups.length === 0) {
    console.error('No pre-INDmoney backup found in backups/ — cannot recover folio units. Aborting.');
    process.exit(1);
  }
  const backupFile = path.join(dir, backups[backups.length - 1]);
  const seeded = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  console.log(`Folio detail from ${path.basename(backupFile)} (${seeded.length} rows)\n`);

  /** ISIN -> [{folioNo, units, source, asOf}] */
  const foliosByIsin = {};
  for (const r of seeded) {
    if (!r.folioNo) continue;
    (foliosByIsin[r.isin] ||= []).push({
      folioNo: String(r.folioNo).split('/')[0].trim(),
      units: r.units.value,
      source: 'groww',
      asOf: r.units.asOf,
    });
  }

  // 2. Token + INDmoney holdings.
  const cs = await db.doc('investment_connections/indmoney').get();
  if (!cs.exists) { console.error('No INDmoney connection stored.'); process.exit(1); }
  const c = cs.data();
  let token = c.accessToken;
  if (c.expiresAt <= Math.floor(Date.now() / 1000) && c.refreshToken) {
    const r = await fetch('https://mcp.indmoney.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: c.refreshToken,
        client_id: process.env.INDMONEY_CLIENT_ID,
        client_secret: process.env.INDMONEY_CLIENT_SECRET,
      }).toString(),
    });
    const t = JSON.parse(await r.text());
    token = t.access_token;
    await db.doc('investment_connections/indmoney').set({
      accessToken: t.access_token,
      refreshToken: t.refresh_token || c.refreshToken,
      expiresAt: Math.floor(Date.now() / 1000) + (t.expires_in || 3600),
      scope: t.scope || c.scope,
      connectedAt: c.connectedAt,
      lastRefreshedAt: Math.floor(Date.now() / 1000),
    });
  }

  const init = await rpc(token, null, 'initialize', {
    protocolVersion: PROTO, capabilities: {}, clientInfo: { name: 'migrate2', version: '1' },
  }, 1);
  await rpc(token, init.sid, 'notifications/initialized', undefined, null);
  const res = await rpc(token, init.sid, 'tools/call', {
    name: 'networth_holdings', arguments: { asset_type: 'MF' },
  }, 3);
  const holdings = unwrap(res.data?.result)?.holdings || [];
  console.log(`INDmoney: ${holdings.length} MF rows\n`);

  // 3. AMFI.
  const txt = await fetch('https://portal.amfiindia.com/spages/NAVAll.txt', {
    headers: { 'User-Agent': 'Mozilla/5.0' },
  }).then((r) => r.text());
  const amfi = [];
  const navByIsin = {};
  for (const line of txt.split('\n')) {
    if (!line.includes(';')) continue;
    const p = line.split(';');
    if (p.length < 6 || p[0].trim().toLowerCase().startsWith('scheme code')) continue;
    const nav = Number(p[p.length - 2]);
    if (!Number.isFinite(nav) || nav <= 0) continue;
    const isin = p[1].trim().toUpperCase();
    if (!isin || isin === '-' || isin.length < 10) continue;
    amfi.push({ isin, full: [p[3], p[4], p[5]].map((x) => (x || '').trim()).filter(Boolean).join(' '), nav });
    navByIsin[isin] = nav;
  }
  console.log(`AMFI: ${amfi.length} schemes\n`);

  // 4. Identify each row's SCHEME (never its folio), then sum per scheme.
  const known = [...new Set(seeded.map((r) => r.isin))];
  const bySchemeIsin = {};
  const review = [];

  for (const h of holdings) {
    const dev = (nav) => Math.abs(nav * h.total_units - h.market_value) / h.market_value * 100;

    // Prefer the seeded ISINs — already verified against AMFI when written.
    let isin = null, name = null;
    const anchor = known
      .filter((i) => navByIsin[i])
      .map((i) => ({ i, d: dev(navByIsin[i]) }))
      .filter((x) => x.d <= VALUE_TOLERANCE_PCT)
      .sort((a, b) => a.d - b.d)[0];
    if (anchor) {
      isin = anchor.i;
      name = seeded.find((r) => r.isin === isin)?.schemeName ?? h.investment;
    } else {
      const ranked = rankIsins(h.investment, amfi);
      const hit = ranked.find((c) => dev(c.nav) <= VALUE_TOLERANCE_PCT);
      if (!hit) {
        review.push(`${h.investment} (${h.total_units} units) — no candidate proved out`);
        continue;
      }
      isin = hit.isin;
      name = hit.full;
    }

    const g = (bySchemeIsin[isin] ||= { isin, schemeName: name, units: 0, cost: 0, value: 0, rows: 0 });
    g.units += h.total_units;
    g.cost += h.invested_amount;
    g.value += h.market_value;
    g.rows += 1;
  }

  // 5. Build the scheme rows.
  const rows = Object.values(bySchemeIsin).map((g) => {
    const folios = (foliosByIsin[g.isin] || []).sort((a, b) => a.folioNo.localeCompare(b.folioNo));
    const folioUnits = folios.reduce((s, f) => s + f.units, 0);
    const drift = folioUnits > 0 ? Math.abs(folioUnits - g.units) / g.units * 100 : 0;
    const flags = ['no_acquisition_date'];
    if (folios.length === 0) flags.push('no_folio_detail');
    if (folios.length > 0 && drift > FOLIO_UNITS_TOLERANCE_PCT) flags.push('folio_units_stale');
    return { ...g, folios, folioUnits, drift, flags };
  }).sort((a, b) => b.value - a.value);

  console.log('PLANNED SCHEME-LEVEL LEDGER:\n');
  for (const r of rows) {
    console.log(`  ${r.isin}  ${r.schemeName}`);
    console.log(`    units ${r.units.toFixed(3)} (${r.rows} INDmoney row${r.rows > 1 ? 's summed' : ''})  value ~${Math.round(r.value)}`);
    if (r.folios.length === 0) {
      console.log(`    folios: none on record`);
    } else {
      console.log(`    folios: ${r.folios.map((f) => `${f.folioNo}=${f.units}`).join('  ')}  (sum ${r.folioUnits.toFixed(3)}, ${r.drift.toFixed(1)}% from scheme total)`);
    }
    if (r.flags.includes('folio_units_stale')) console.log(`    -> FOLIO DETAIL STALE: a fresh CAS would refresh the split`);
  }
  if (review.length) {
    console.log('\nNOT IMPORTED:');
    for (const x of review) console.log('  ' + x);
  }

  const total = rows.reduce((s, r) => s + r.value, 0);
  console.log(`\n${rows.length} scheme rows from ${holdings.length} INDmoney rows`);
  console.log(`With folio detail : ${rows.filter((r) => r.folios.length > 0).length}`);
  console.log(`Flagged stale     : ${rows.filter((r) => r.flags.includes('folio_units_stale')).length}`);
  console.log(`Portfolio value   : Rs.${Math.round(total).toLocaleString('en-IN')}`);

  if (!commit) {
    console.log('\nDRY RUN — nothing written. Re-run with --commit.');
    process.exit(0);
  }

  const before = await db.collection(COLLECTION).get();
  fs.writeFileSync(
    path.join(dir, `holdings-before-scheme-rekey-${AS_OF}.json`),
    JSON.stringify(before.docs.map((d) => d.data()), null, 2),
  );

  const batch = db.batch();
  for (const d of before.docs) batch.delete(d.ref);
  for (const r of rows) {
    batch.set(db.collection(COLLECTION).doc(r.isin), {
      key: r.isin,
      isin: r.isin,
      schemeName: r.schemeName,
      form: 'SOA',
      units: { value: Number(r.units.toFixed(4)), source: 'indmoney', asOf: AS_OF },
      costBasis: { value: Math.round(r.cost), source: 'indmoney', asOf: AS_OF },
      folios: r.folios,
      lots: [],
      flags: r.flags,
      conflicts: [],
      updatedAt: Date.now(),
    });
  }
  await batch.commit();
  const after = await db.collection(COLLECTION).get();
  console.log(`\nREKEYED. Ledger now holds ${after.size} scheme rows.`);
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
