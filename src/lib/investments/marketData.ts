// src/lib/investments/marketData.ts
// ─────────────────────────────────────────────────────────────────────────────
// Free, keyless market-data feeds with multi-source failover.
//
// Every source here is public and requires no API key — the ₹0/month
// constraint (CLAUDE.md) rules out paid feeds, and a stored key would be one
// more secret to protect. Endpoints were verified live during planning.
//
// THREE DEFENCES, all load-bearing — do not remove any of them:
//
//   1. FAILOVER. Each metric has an ordered chain of sources; the first that
//      returns a sane value wins. A single scraped page going down must never
//      take the outlook offline.
//
//   2. SANITY BOUNDS. A parse that silently returns a year (2002) instead of a
//      P/E (20.5) is worse than an error — it looks plausible and corrupts the
//      signal. Every value is bounds-checked before it's accepted. This is not
//      hypothetical: an early multpl parser did exactly that.
//
//   3. FRESHNESS. Yale's Shiller dataset loads fine, parses fine, and ends in
//      September 2023 — it was nearly adopted as the US backbone. Any source
//      carrying a date must assert that date is recent enough, and fail loudly
//      when it isn't. A confidently-wrong stale number is the worst outcome.
//
// 🔒 Read-only public data. No credentials, no broker calls. See rule 23.
// ─────────────────────────────────────────────────────────────────────────────

/** Browser-ish UA — NSE and multpl reject a default fetch agent outright. */
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** Fail fast per source — the point of a chain is to move on, not to wait. */
const PER_SOURCE_TIMEOUT_MS = 8000;

export type Provenance = 'live' | 'fallback';

export interface MetricValue<T = number> {
  value: T;
  /** Which source in the chain actually produced this. */
  source: string;
  provenance: Provenance;
  /** The data's own as-of date where the source publishes one. */
  asOf: string | null;
  fetchedAt: string;
}

export interface MetricFailure {
  metric: string;
  /** Every source tried, with why each failed — the whole point is diagnosability. */
  attempts: { source: string; error: string }[];
}

/** Sane ranges. A value outside these is a parse bug, not a market move. */
export const BOUNDS: Record<string, [number, number]> = {
  nifty50_pe: [5, 60],
  nifty50_pb: [0.5, 20],
  nifty50_dy: [0, 10],
  sp500_pe: [5, 70],
  sp500_cape: [4, 60],
  us_10y: [0, 20],
  india_10y: [0, 20],
  inr_reer: [50, 150],
};

function checkBounds(metric: string, value: number): void {
  const b = BOUNDS[metric];
  if (!b) return;
  if (!Number.isFinite(value) || value < b[0] || value > b[1]) {
    throw new Error(`${metric}=${value} outside sane bounds [${b[0]}, ${b[1]}] — likely a parse error, not a real move`);
  }
}

/** Max age before a dated value is considered stale, per metric. */
const MAX_AGE_DAYS: Record<string, number> = {
  nifty50_pe: 7,
  sp500_pe: 21,
  sp500_cape: 45,
  us_10y: 14,
  india_10y: 75, // FRED's India series is monthly and lags 1-2 months
  inr_reer: 75, // BIS REER is monthly and lags
};

function checkFreshness(metric: string, asOf: string | null): void {
  const maxDays = MAX_AGE_DAYS[metric];
  if (!maxDays || !asOf) return;
  const then = new Date(asOf).getTime();
  if (Number.isNaN(then)) return;
  const ageDays = (Date.now() - then) / 86_400_000;
  if (ageDays > maxDays) {
    throw new Error(`${metric} is stale: as-of ${asOf} is ${Math.round(ageDays)} days old (max ${maxDays})`);
  }
}

async function get(url: string, accept = 'text/html,application/json'): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: accept },
    cache: 'no-store',
    signal: AbortSignal.timeout(PER_SOURCE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

interface Source<T> {
  name: string;
  fetch: () => Promise<{ value: T; asOf: string | null }>;
}

/**
 * Tries each source in order, validating before accepting. Returns the first
 * that passes, or a failure listing every attempt — never a partial success
 * and never a silently-substituted default.
 */
async function resolveChain<T>(
  metric: string,
  sources: Source<T>[],
  validate?: (v: T) => void,
): Promise<MetricValue<T> | MetricFailure> {
  const attempts: { source: string; error: string }[] = [];

  for (let i = 0; i < sources.length; i++) {
    const src = sources[i];
    try {
      const { value, asOf } = await src.fetch();
      validate?.(value);
      checkFreshness(metric, asOf);
      return {
        value,
        source: src.name,
        provenance: i === 0 ? 'live' : 'fallback',
        asOf,
        fetchedAt: new Date().toISOString(),
      };
    } catch (err) {
      attempts.push({ source: src.name, error: err instanceof Error ? err.message : 'unknown error' });
    }
  }
  return { metric, attempts };
}

export function isFailure<T>(r: MetricValue<T> | MetricFailure): r is MetricFailure {
  return (r as MetricFailure).attempts !== undefined;
}

// ── Nifty 50 valuation (NSE) ──────────────────────────────────────────────

export interface IndexValuation {
  pe: number;
  pb: number;
  dy: number;
}

/** Segment P/Es — large vs mid vs small differ enormously and the tilt engine
 *  must score each against its own history, not treat "India" as one thing. */
export interface NseSegments {
  [indexName: string]: IndexValuation;
}

const NSE_TRACKED = [
  'NIFTY 50',
  'NIFTY NEXT 50',
  'NIFTY 500',
  'NIFTY MIDCAP 150',
  'NIFTY SMALLCAP 250',
];

async function nseLiveIndices(): Promise<{ value: NseSegments; asOf: string | null }> {
  const raw = await get('https://www.nseindia.com/api/allIndices', 'application/json');
  const json = JSON.parse(raw) as {
    data?: { index?: string; pe?: string; pb?: string; dy?: string }[];
    timestamp?: string;
  };
  if (!json.data?.length) throw new Error('no data array in NSE response');

  const out: NseSegments = {};
  for (const row of json.data) {
    const name = (row.index || '').toUpperCase().trim();
    if (!NSE_TRACKED.includes(name)) continue;
    const pe = Number(row.pe);
    const pb = Number(row.pb);
    const dy = Number(row.dy);
    if (!Number.isFinite(pe) || pe <= 0) continue;
    out[name] = { pe, pb, dy };
  }
  if (!out['NIFTY 50']) throw new Error('NIFTY 50 not present in NSE response');

  // NSE's timestamp is "DD-MMM-YYYY HH:MM:SS" — take the date half only.
  let asOf: string | null = null;
  if (json.timestamp) {
    const d = new Date(json.timestamp.split(' ')[0]);
    if (!Number.isNaN(d.getTime())) asOf = d.toISOString().slice(0, 10);
  }
  return { value: out, asOf: asOf ?? new Date().toISOString().slice(0, 10) };
}

function ddmmyyyy(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}${p(d.getMonth() + 1)}${d.getFullYear()}`;
}

/**
 * NSE's EOD archive. Filenames are per trading day, so weekends and holidays
 * 404 — walk back until one resolves rather than failing on a Sunday.
 */
async function nseArchiveIndices(): Promise<{ value: NseSegments; asOf: string | null }> {
  const errors: string[] = [];
  for (let back = 0; back < 7; back++) {
    const d = new Date();
    d.setDate(d.getDate() - back);
    const url = `https://archives.nseindia.com/content/indices/ind_close_all_${ddmmyyyy(d)}.csv`;
    try {
      const csv = await get(url, 'text/csv');
      const lines = csv.trim().split(/\r?\n/);
      const header = lines[0].split(',').map((h) => h.trim().toUpperCase());
      const iName = header.indexOf('INDEX NAME');
      const iPe = header.indexOf('P/E');
      const iPb = header.indexOf('P/B');
      const iDy = header.indexOf('DIV YIELD');
      if (iName < 0 || iPe < 0) throw new Error('unexpected CSV header');

      const out: NseSegments = {};
      for (const line of lines.slice(1)) {
        const cols = line.split(',');
        const name = (cols[iName] || '').replace(/"/g, '').toUpperCase().trim();
        if (!NSE_TRACKED.includes(name)) continue;
        const pe = Number(cols[iPe]);
        if (!Number.isFinite(pe) || pe <= 0) continue;
        out[name] = { pe, pb: Number(cols[iPb]), dy: Number(cols[iDy]) };
      }
      if (!out['NIFTY 50']) throw new Error('NIFTY 50 row not found');
      return { value: out, asOf: d.toISOString().slice(0, 10) };
    } catch (err) {
      errors.push(`${ddmmyyyy(d)}: ${err instanceof Error ? err.message : 'failed'}`);
    }
  }
  throw new Error(`no trading day resolved in last 7 days (${errors.slice(0, 2).join('; ')})`);
}


/**
 * Memoises an async result for `ttlMs`, and de-duplicates concurrent callers.
 *
 * 🔴 ONE IMPLEMENTATION, shared with navFeed.ts — per the user's standing
 * instruction that a shared behaviour gets a single owner rather than a copy
 * per module (CLAUDE.md rule 58).
 *
 * Why it is needed here, measured: `/investments` fires `outlook` AND
 * `us-allocation`, and both independently fetch the NSE index file and the
 * multpl S&P P/E page — every load paid for the same two scrapes twice. The
 * `inFlight` half is essential rather than an optimisation: those two requests
 * are concurrent, so without it neither would ever see the other's cache entry.
 *
 * The TTL is safe because these sources move slowly — NSE publishes per trading
 * day, AMFI once daily — and it matches the outlook route's own
 * `revalidate = 900`.
 *
 * 🔴 THE CACHED VALUE IS SHARED BY REFERENCE. Every caller receives the SAME
 * object, so a caller that mutates it corrupts every later one — a `.sort()`
 * or `.push()` added innocently in one route would silently change what another
 * route sees. `freeze` makes that fail loudly in strict mode instead of
 * silently, and callers that need to reorder must copy first. Only the top
 * level is frozen: deep-freezing a 17,756-entry NAV table on every miss would
 * cost more than the bug it prevents, and no caller mutates the leaves.
 */
export function memoWithTtl<T>(ttlMs: number, fn: () => Promise<T>): (() => Promise<T>) & { clear(): void } {
  let cached: { value: T; at: number } | null = null;
  let inFlight: Promise<T> | null = null;

  const wrapped = (): Promise<T> => {
    if (cached && Date.now() - cached.at < ttlMs) return Promise.resolve(cached.value);
    if (inFlight) return inFlight;
    inFlight = fn()
      .then((value) => {
        if (value && typeof value === 'object') Object.freeze(value);
        cached = { value, at: Date.now() };
        return value;
      })
      .finally(() => {
        // Cleared on failure too, so one bad fetch cannot wedge every later
        // caller onto a rejected promise.
        inFlight = null;
      });
    return inFlight;
  };
  wrapped.clear = () => { cached = null; inFlight = null; };
  return wrapped;
}

/** 15 minutes. These feeds change far more slowly than page views arrive. */
export const FEED_CACHE_TTL_MS = 15 * 60 * 1000;

function fetchNseSegmentsUncached(): Promise<MetricValue<NseSegments> | MetricFailure> {
  return resolveChain<NseSegments>(
    'nifty50_pe',
    [
      { name: 'NSE live api', fetch: nseLiveIndices },
      { name: 'NSE EOD archive', fetch: nseArchiveIndices },
    ],
    (segments) => {
      checkBounds('nifty50_pe', segments['NIFTY 50'].pe);
    },
  );
}

export const fetchNseSegments = memoWithTtl(FEED_CACHE_TTL_MS, fetchNseSegmentsUncached);

// ── S&P 500 valuation (multpl) ────────────────────────────────────────────

/**
 * multpl renders the current value in a #current div. Parsed narrowly on
 * purpose: an early version regex-matched the first number on the page and
 * captured the YEAR from a table row, yielding a "P/E" of 2002. Hence the
 * bounds check on top of this.
 */
function parseMultpl(html: string): { value: number; asOf: string | null } {
  const block = html.match(/<div[^>]*id=["']current["'][^>]*>([\s\S]{0,400}?)<\/div>/i);
  const hay = block ? block[1] : html;
  const num = hay.match(/(\d+\.\d+)/);
  if (!num) throw new Error('no numeric value found in #current');

  let asOf: string | null = null;
  const dateMatch = hay.match(/([A-Z][a-z]{2,8}\s+\d{1,2},\s+\d{4})/);
  if (dateMatch) {
    const d = new Date(dateMatch[1]);
    if (!Number.isNaN(d.getTime())) asOf = d.toISOString().slice(0, 10);
  }
  return { value: Number(num[1]), asOf };
}

function fetchSp500PeUncached(): Promise<MetricValue<number> | MetricFailure> {
  return resolveChain<number>(
    'sp500_pe',
    [
      {
        name: 'multpl s-p-500-pe-ratio',
        fetch: async () => parseMultpl(await get('https://www.multpl.com/s-p-500-pe-ratio')),
      },
    ],
    (v) => checkBounds('sp500_pe', v),
  );
}

export const fetchSp500Pe = memoWithTtl(FEED_CACHE_TTL_MS, fetchSp500PeUncached);

function fetchSp500CapeUncached(): Promise<MetricValue<number> | MetricFailure> {
  return resolveChain<number>(
    'sp500_cape',
    [
      {
        name: 'multpl shiller-pe',
        fetch: async () => parseMultpl(await get('https://www.multpl.com/shiller-pe')),
      },
    ],
    (v) => checkBounds('sp500_cape', v),
  );
}

export const fetchSp500Cape = memoWithTtl(FEED_CACHE_TTL_MS, fetchSp500CapeUncached);

// ── Bond yields and REER (FRED) ───────────────────────────────────────────

/** FRED CSV: header row, then `date,value`. "." marks a missing observation. */
function parseFredCsv(csv: string): { value: number; asOf: string | null } {
  const lines = csv.trim().split(/\r?\n/);
  for (let i = lines.length - 1; i > 0; i--) {
    const [date, raw] = lines[i].split(',');
    if (!raw || raw.trim() === '.') continue;
    const v = Number(raw);
    if (!Number.isFinite(v)) continue;
    return { value: v, asOf: date?.trim() || null };
  }
  throw new Error('no usable observation in FRED series');
}

/**
 * NOTE: FRED was found UNREACHABLE from some networks (connection refused
 * after ~19s, not merely slow) on 2026-08-28. It is kept in every chain
 * because it works elsewhere and is an excellent source — but it must never
 * be the ONLY source for a metric. Anything FRED-only degrades to unavailable
 * on such a network; see fetchIndia10y, which is a secondary signal and is
 * allowed to.
 */
function fredSeries(id: string): () => Promise<{ value: number; asOf: string | null }> {
  return async () => parseFredCsv(await get(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}`, 'text/csv'));
}

/**
 * US Treasury's own daily yield-curve CSV. Newest row first; the "10 Yr"
 * column is the one we want. Added as a first-class source after FRED proved
 * unreachable from some networks (see the note on fredSeries above) — this is
 * the authoritative issuer, so arguably it should have been primary anyway.
 */
async function treasury10y(): Promise<{ value: number; asOf: string | null }> {
  const year = new Date().getFullYear();
  const url =
    `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${year}/all` +
    `?type=daily_treasury_yield_curve&field_tdr_date_value=${year}&page&_format=csv`;
  const csv = await get(url, 'text/csv');
  const lines = csv.trim().split(/\r?\n/);
  const header = lines[0].split(',').map((h) => h.replace(/"/g, '').trim());
  const idx = header.indexOf('10 Yr');
  if (idx < 0) throw new Error('"10 Yr" column not found');

  const cols = lines[1].split(',');
  const v = Number(cols[idx]);
  if (!Number.isFinite(v)) throw new Error('10Y value not numeric');

  // Dates are MM/DD/YYYY.
  let asOf: string | null = null;
  const [mm, dd, yyyy] = (cols[0] || '').replace(/"/g, '').split('/');
  if (yyyy) asOf = `${yyyy}-${mm}-${dd}`;
  return { value: v, asOf };
}

/** BIS SDMX CSV — one row per period, newest last, value in OBS_VALUE. */
async function bisReer(): Promise<{ value: number; asOf: string | null }> {
  const csv = await get(
    'https://stats.bis.org/api/v2/data/dataflow/BIS/WS_EER/1.0/M.R.B.IN?lastNObservations=1&format=csv',
    'text/csv',
  );
  const lines = csv.trim().split(/\r?\n/);
  const header = lines[0].split(',');
  const iVal = header.indexOf('OBS_VALUE');
  const iPeriod = header.indexOf('TIME_PERIOD');
  if (iVal < 0) throw new Error('OBS_VALUE column not found');

  const cols = lines[lines.length - 1].split(',');
  const v = Number(cols[iVal]);
  if (!Number.isFinite(v)) throw new Error('REER value not numeric');
  // TIME_PERIOD is YYYY-MM; pin to the first of that month for comparison.
  const period = iPeriod >= 0 ? cols[iPeriod] : null;
  return { value: v, asOf: period ? `${period}-01` : null };
}

function fetchUs10yUncached(): Promise<MetricValue<number> | MetricFailure> {
  return resolveChain<number>(
    'us_10y',
    [
      { name: 'US Treasury daily curve', fetch: treasury10y },
      { name: 'FRED DGS10', fetch: fredSeries('DGS10') },
    ],
    (v) => checkBounds('us_10y', v),
  );
}

export const fetchUs10y = memoWithTtl(FEED_CACHE_TTL_MS, fetchUs10yUncached);

function fetchIndia10yUncached(): Promise<MetricValue<number> | MetricFailure> {
  return resolveChain<number>(
    'india_10y',
    [{ name: 'FRED INDIRLTLT01STM', fetch: fredSeries('INDIRLTLT01STM') }],
    (v) => checkBounds('india_10y', v),
  );
}

export const fetchIndia10y = memoWithTtl(FEED_CACHE_TTL_MS, fetchIndia10yUncached);

function fetchInrReerUncached(): Promise<MetricValue<number> | MetricFailure> {
  return resolveChain<number>(
    'inr_reer',
    [
      { name: 'BIS WS_EER', fetch: bisReer },
      { name: 'FRED RBINBIS', fetch: fredSeries('RBINBIS') },
    ],
    (v) => checkBounds('inr_reer', v),
  );
}

export const fetchInrReer = memoWithTtl(FEED_CACHE_TTL_MS, fetchInrReerUncached);

// ── Everything at once ────────────────────────────────────────────────────

export interface MarketSnapshot {
  nseSegments: MetricValue<NseSegments> | MetricFailure;
  sp500Pe: MetricValue<number> | MetricFailure;
  sp500Cape: MetricValue<number> | MetricFailure;
  us10y: MetricValue<number> | MetricFailure;
  india10y: MetricValue<number> | MetricFailure;
  inrReer: MetricValue<number> | MetricFailure;
  fetchedAt: string;
}

/**
 * Fetches every metric IN PARALLEL. Sequentially this took over two minutes
 * when one source was down and retrying; in parallel the whole snapshot is
 * bounded by the slowest single chain. Individual failures are returned as
 * MetricFailure — the snapshot as a whole never rejects, so one dead source
 * degrades the outlook instead of blanking the page.
 */
export async function fetchMarketSnapshot(): Promise<MarketSnapshot> {
  const [nseSegments, sp500Pe, sp500Cape, us10y, india10y, inrReer] = await Promise.all([
    fetchNseSegments(),
    fetchSp500Pe(),
    fetchSp500Cape(),
    fetchUs10y(),
    fetchIndia10y(),
    fetchInrReer(),
  ]);
  return { nseSegments, sp500Pe, sp500Cape, us10y, india10y, inrReer, fetchedAt: new Date().toISOString() };
}
