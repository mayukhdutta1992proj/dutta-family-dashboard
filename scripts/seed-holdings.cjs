// scripts/seed-holdings.cjs
// ─────────────────────────────────────────────────────────────────────────────
// Seeds the holdings ledger from a standalone node process.
//
// WHY THIS EXISTS: the Next dev server in some sandboxed environments cannot
// reach Firestore (TLS / restricted egress), while a plain node process can —
// verified 2026-08-29: write 1.9s, read, delete, all clean. So this is the way
// to get real holdings into the ledger for testing the India allocation panel
// without waiting on a deploy.
//
// It writes the SAME document shape src/lib/investments/holdings.ts produces,
// so the app reads it with no special-casing.
//
//   node scripts/seed-holdings.cjs --dry     # print what would be written
//   node scripts/seed-holdings.cjs           # write it
//   node scripts/seed-holdings.cjs --clear   # remove everything it seeded
//
// Data is the real Groww export (2026-08-23), ISINs AMFI-verified and
// cross-checked by units x NAV. NAVs and current values are never stored —
// they are fetched live, so this file holds only units and cost basis.
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config({ path: '.env.local' });
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

const COLLECTION = 'investment_holdings';
const AS_OF = new Date().toISOString().slice(0, 10);

// ── EDIT ME ──────────────────────────────────────────────────────────────
// folioNo + isin is the dedupe key. Names are used verbatim by the app, so
// enter them exactly as they read in Groww / CAMS.
const HOLDINGS = [
  // Source: Groww MF export, 2026-08-23. Units and Invested Value are
  // exactly as exported. Every ISIN was matched to live AMFI data AND
  // validated by units x NAV against Groww's own Current Value — all 18
  // agree within 1.5%, which is just NAV drift since the export date.
  //
  // Two auto-matches were WRONG and are corrected here:
  //   - 'Equity & Debt' matched PSU Equity; the fund was RENAMED to
  //     'ICICI Prudential Aggressive Hybrid Fund' (INF109K01Y07).
  //   - 'Midcap' matched the Nifty Midcap 150 INDEX fund; the active
  //     fund is INF109K011N7.
  // Plan (Direct vs Regular) follows the exported name: several ELSS
  // folios and SBI Small Cap are genuinely Regular-plan holdings.
  //
  // 🔐 The export's header block carries name, mobile and PAN. None of
  // it is here, and none of it is ever written to Firestore.
  { schemeName: 'ICICI Prudential ELSS Tax Saver Fund Growth', isin: 'INF109K01464', folioNo: '7771035', units: 568.111, costBasis: 255843 },
  { schemeName: 'SBI Healthcare Opportunities Fund Direct Plan Growth', isin: 'INF200K01UP2', folioNo: '50617046', units: 185.523, costBasis: 109994 },
  { schemeName: 'ICICI Prudential Equity & Debt Fund Direct Growth', isin: 'INF109K01Y07', folioNo: '29801137', units: 456.862, costBasis: 149992 },
  { schemeName: 'SBI Gold Direct Plan Growth', isin: 'INF200K01RP8', folioNo: '47354218', units: 1057.817, costBasis: 49998 },
  { schemeName: 'SBI Healthcare Opportunities Fund Direct Plan Growth', isin: 'INF200K01UP2', folioNo: '47354218', units: 12.367, costBasis: 6299 },
  { schemeName: 'HDFC Flexi Cap Direct Plan Growth', isin: 'INF179K01UT0', folioNo: '19586341', units: 67.248, costBasis: 134395 },
  { schemeName: 'HDFC NIFTY Midcap 150 Index Fund Direct Growth', isin: 'INF179KC1GC8', folioNo: '42619774', units: 5633.576, costBasis: 109995 },
  { schemeName: 'Parag Parikh Flexi Cap Fund Direct Growth', isin: 'INF879O01027', folioNo: '11377219', units: 1780.558, costBasis: 119994 },
  { schemeName: 'ICICI Prudential ELSS Tax Saver Fund Growth', isin: 'INF109K01464', folioNo: '9945379', units: 427.904, costBasis: 215995 },
  { schemeName: 'JioBlackRock Flexi Cap Fund Direct Growth', isin: 'INF22M001093', folioNo: '2320716', units: 1776.208, costBasis: 17699 },
  { schemeName: 'ICICI Prudential Midcap Direct Plan Growth', isin: 'INF109K011N7', folioNo: '45065255', units: 5.263, costBasis: 2000 },
  { schemeName: 'SBI Children\'s Fund Investment Plan Growth', isin: 'INF200KA1Q99', folioNo: '48665085', units: 219.237, costBasis: 10000 },
  { schemeName: 'SBI Small Cap Fund Growth', isin: 'INF200K01T28', folioNo: '20820702', units: 1696.942, costBasis: 165743 },
  { schemeName: 'HDFC Mid Cap Fund Direct Growth', isin: 'INF179K01XQ0', folioNo: '42619774', units: 652.777, costBasis: 149992 },
  { schemeName: 'Aditya Birla Sun Life ELSS Tax Saver Growth', isin: 'INF209K01108', folioNo: '1019282079', units: 2120.889, costBasis: 71998 },
  { schemeName: 'HDFC ELSS Tax Saver Fund Growth', isin: 'INF179K01BB8', folioNo: '10202934', units: 241.676, costBasis: 179392 },
  { schemeName: 'HDFC Mid Cap Fund Direct Growth', isin: 'INF179K01XQ0', folioNo: '10202934', units: 202.162, costBasis: 15000 },
  { schemeName: 'HDFC Small Cap Fund Direct Growth', isin: 'INF179KA1RW5', folioNo: '42619774', units: 1000.356, costBasis: 160992 },
];
// ─────────────────────────────────────────────────────────────────────────

function normaliseFolio(f) {
  if (!f) return null;
  return f.split('/')[0].trim() || null;
}
function holdingKey(folioNo, isin) {
  return `${normaliseFolio(folioNo) ?? '-'}|${isin.trim().toUpperCase()}`;
}
function docId(key) {
  return key.replace(/\//g, '_');
}

/** Mirrors computeFlags() in src/lib/investments/holdings.ts. */
function flagsFor(h) {
  const flags = [];
  if (!h.lots || h.lots.length === 0) flags.push('no_acquisition_date');
  if (h.costBasis === null) flags.push('cost_basis_missing');
  if (h.units.value === 0) flags.push('dormant_zero_balance');
  return flags;
}

function toDoc(row) {
  const key = holdingKey(row.folioNo, row.isin);
  const h = {
    key,
    folioNo: normaliseFolio(row.folioNo),
    isin: row.isin.trim().toUpperCase(),
    schemeName: row.schemeName.trim(),
    form: 'SOA',
    units: { value: row.units, source: 'manual', asOf: AS_OF },
    costBasis:
      row.costBasis === null || row.costBasis === undefined
        ? null
        : { value: row.costBasis, source: 'manual', asOf: AS_OF },
    lots: [],
    flags: [],
    conflicts: [],
    updatedAt: Date.now(),
  };
  h.flags = flagsFor(h);
  return h;
}

function db() {
  const raw = process.env.FIREBASE_ADMIN_PRIVATE_KEY || '';
  const privateKey = raw.split(String.fromCharCode(92, 110)).join('\n');
  const app = initializeApp({
    credential: cert({
      projectId: process.env.FIREBASE_ADMIN_PROJECT_ID,
      clientEmail: process.env.FIREBASE_ADMIN_CLIENT_EMAIL,
      privateKey,
    }),
  });
  const d = getFirestore(app);
  d.settings({ preferRest: true });
  return d;
}

(async () => {
  const mode = process.argv[2];
  const docs = HOLDINGS.map(toDoc);

  if (mode === '--dry') {
    console.log(`Would write ${docs.length} holdings to "${COLLECTION}":\n`);
    for (const d of docs) {
      console.log(`  ${d.key}`);
      console.log(`    ${d.schemeName}`);
      console.log(`    units ${d.units.value}  costBasis ${d.costBasis ? d.costBasis.value : '(none)'}  flags [${d.flags.join(', ')}]`);
    }
    console.log('\nNothing written. Re-run without --dry to commit.');
    process.exit(0);
  }

  const store = db();

  if (mode === '--clear') {
    let n = 0;
    for (const d of docs) {
      await store.collection(COLLECTION).doc(docId(d.key)).delete();
      n += 1;
    }
    console.log(`Removed ${n} seeded holdings from "${COLLECTION}".`);
    process.exit(0);
  }

  const batch = store.batch();
  for (const d of docs) batch.set(store.collection(COLLECTION).doc(docId(d.key)), d);
  await batch.commit();

  const check = await store.collection(COLLECTION).get();
  console.log(`Wrote ${docs.length} holdings. Collection now has ${check.size} document(s).`);
  console.log('Open /investments — the India sleeve should now populate.');
  process.exit(0);
})().catch((e) => {
  console.error('FAILED:', e.code || '', e.message);
  process.exit(1);
});
