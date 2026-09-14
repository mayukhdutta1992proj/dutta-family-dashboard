'use client';
// src/app/investments/holdings/page.tsx
// The holdings ledger — view what's recorded, add positions by hand.
//
// Manual entry is the PERMANENT fallback, not a stopgap: MF Central's API is
// closed by AMFI directive, Account Aggregator needs FIU licensing, and
// Groww's MCP explicitly refuses mutual funds — so a path that works without
// any import has to exist.
import { HideAmountsToggle, MASK, formatInr, useHideAmounts } from '@/components/investments/AmountPrivacy';
//
// "Sync from INDmoney" is the automated path, covering BOTH US stocks/ETFs and
// Indian mutual funds. It updates units and value only: INDmoney carries no
// acquisition dates, so tax and ELSS lock-in still need a CAS import. All
// three routes merge into this one ledger.
//
// Same gating and dark visual language as its parent — proxy.ts matches
// startsWith('/investments'), so this needs no new rule.

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import AppShell from '@/components/layout/AppShell';
import { useAuth, hasInvestmentsAccess } from '@/contexts/AuthContext';
import { offlineSafeNavigate } from '@/lib/offlineSafeNavigate';
import { fetchJsonWithRetry } from '@/lib/retryFetch';
import { CasPasswordError, extractCasText } from '@/lib/investments/casPdfClient';
import { parseCasText } from '@/lib/investments/casParser';
import {
  detectSpreadsheetFormat,
  detectStatementFormat,
  matchSchemeToLedger,
  parseElssText,
  parseGrowwOrders,
  parseCdslBoDetails,
  parseHdfcDematCsv,
  parseHdfcDematXlsx,
  splitCsvLine,
} from '@/lib/investments/statementParsers';
import { readXlsxRows } from '@/lib/investments/xlsxClient';
import { monthKey, type ContributionRecord, type ReconcileResult } from '@/lib/investments/contributions';
import toast from 'react-hot-toast';

const TRAIL = [
  { label: 'Home', path: '/controller' },
  { label: 'Finance', path: '/finance' },
  { label: 'Investment Horizon', path: '/investments' },
] as const;


function Micro({ children }: { children: React.ReactNode }) {
  return <div className="font-body text-[10px] uppercase tracking-[0.18em] text-white/40">{children}</div>;
}

const FI_TYPES = ['FD', 'RD', 'PPF', 'EPF', 'NPS', 'Gratuity', 'Other'] as const;

interface FiEntry {
  id: string;
  date: string;
  instrument: string;
  label: string;
  kind: 'deposit' | 'withdrawal';
  amount: number;
  /** Accrued balance as at this entry's date. Computed server-side. */
  balanceAfter: number;
}

interface FiSummary {
  totalDeposited: number;
  totalWithdrawn: number;
  /** Cash that moved. The ACTUAL. */
  contributed: number;
  /** Computed by compounding each movement from its own date. DERIVED. */
  accruedInterest: number;
  /** contributed + accruedInterest. */
  balance: number;
  entryCount: number;
  byInstrument: { instrument: string; balance: number }[];
  overdrawn: boolean;
  accruedTo: string;
}

type SignalLevel = 'green' | 'amber' | 'red';

interface IndSignal {
  level: SignalLevel;
  headline: string;
  facets: { id: string; label: string; level: SignalLevel; detail: string }[];
}

interface FolioSlice {
  folioNo: string;
  units: number;
  source: string;
  asOf: string;
}

interface HoldingRow {
  key: string;
  /**
   * One row per SCHEME, with folios listed inside it (holdings.ts rule 3).
   * INDmoney cannot tell folios apart, so this is populated only by CAS,
   * Groww or manual entry — and may legitimately be empty.
   */
  folios: FolioSlice[];
  isin: string;
  lastPrice?: { value: number; source: string; asOf: string } | null;
  schemeName: string;
  form: string;
  units: { value: number; source: string; asOf: string };
  costBasis: { value: number; source: string; asOf: string } | null;
  lots: unknown[];
  /** "2015-09-04 → 2026-08-05" — earliest to latest acquisition, from the server. */
  lotRange?: string | null;
  flags: string[];
  conflicts: { field: string; sourceA: string; valueA: number; sourceB: string; valueB: number }[];
  currentValueInr: number | null;
  /** PRICE movement since the last daily mark — performance, and the only part
   *  coloured. NULL when not comparable: no baseline, bought since, unpriced,
   *  or a mark taken before unit counts were stored. Never zero as a stand-in. */
  priceChangeInr?: number | null;
  priceChangePct?: number | null;
  /** Value added (+) or withdrawn (−) by units arriving or leaving. NOT a gain. */
  newMoneyInr?: number | null;
}

/** A traffic light. Colour is never the only cue — every lamp sits beside
 *  its own text label, so this reads the same without colour vision. */
function Lamp({ level, className = '' }: { level: SignalLevel; className?: string }) {
  const tone =
    level === 'green'
      ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.55)]'
      : level === 'amber'
        ? 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.55)]'
        : 'bg-red-400 shadow-[0_0_8px_rgba(248,113,113,0.55)]';
  const word = level === 'green' ? 'OK' : level === 'amber' ? 'Attention' : 'Problem';
  return (
    <span
      role="img"
      aria-label={word}
      title={word}
      className={`inline-block w-2.5 h-2.5 rounded-full ${tone} ${className}`}
    />
  );
}

interface Coverage {
  total: number;
  withFullLotHistory: number;
  unitsOnly: number;
  missingCostBasis: number;
  withConflicts: number;
  dormant: number;
  withoutFolioDetail: number;
  staleFolioDetail: number;
  missingDates: number;
  partialHistory: number;
  taxUnavailable: { key: string; schemeName: string; reason: string }[];
}

interface HoldingsResponse {
  holdings: HoldingRow[];
  /** Date of the mark the per-row change is measured against, or null when
   *  there is no earlier mark yet. Shown, because a two-day-old comparison
   *  must not read as "today". */
  changeSince?: string | null;
  coverage: Coverage;
  portfolio: {
    /** The three sleeves, kept separate — nothing in one moves another. */
    indiaMfInr: number;
    indiaMfCount: number;
    indiaEquityInr: number;
    indiaEquityCount: number;
    sgbInr: number;
    sgbCount: number;
    usInr: number;
    usCount: number;
    fixedIncomeInr: number | null;
    fixedIncomeError: string | null;
    /** MF + US only. */
    marketInr: number;
    /** All three. The only figure that moves when any sleeve changes. */
    totalInr: number;
    totalIsPartial: boolean;
    valuedCount: number;
    unvaluedSchemes: string[];
  };
  nav: { source: string | null; asOf: string | null; error: string | null };
  ledgerError: string | null;
}

const FLAG_LABEL: Record<string, string> = {
  no_acquisition_date: 'no dates',
  units_conflict: 'units conflict',
  cost_basis_missing: 'no cost basis',
  dormant_zero_balance: 'dormant',
  incomplete_lot_history: 'partial history',
  no_folio_detail: 'no folio detail',
  folio_units_stale: 'folio detail stale',
  redemptions_inferred: 'redemption inferred',
};

export default function HoldingsPage() {
  const { user, loading } = useAuth();
  const router = useRouter();

  // 🔴 Hide-amounts toggle (shared across Horizon, Goals and Holdings). Every
  // rupee figure on this page formats through `inr`, so shadowing it here masks
  // them all while percentages stay visible. Declared with the other hooks,
  // ABOVE any early return — a hook placed after one broke this page before.
  const [amountsHidden, toggleAmounts] = useHideAmounts();
  const inr = (n: number) => (amountsHidden ? MASK : formatInr(n));

  const [data, setData] = useState<HoldingsResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  /** null = not yet checked / unknown. Known BEFORE the click, deliberately. */
  const [indConnected, setIndConnected] = useState<boolean | null>(null);
  const [signal, setSignal] = useState<IndSignal | null>(null);

  // This month's saved contribution, shown under the sleeve breakdown.
  const [thisMonth, setThisMonth] = useState<ContributionRecord | null>(null);
  // 🔴 Tri-state, not a bare null. "Nothing saved yet" and "could not read the
  // ledger" are different answers (rule 36) and only the FIRST should invite a
  // save — prompting after a failed read would tell the user to redo work they
  // may already have done.
  const [contribState, setContribState] = useState<'loading' | 'ok' | 'error'>('loading');
  // Deltas the user has dismissed from the view. Session-only: an ignored
  // change is a display preference for this sitting, not a fact about the
  // record, and must never alter what is stored.
  const [ignoredDeltas, setIgnoredDeltas] = useState<string[]>([]);
  const [recon, setRecon] = useState<ReconcileResult | null>(null);
  const [reconBusy, setReconBusy] = useState(false);
  const [reconNote, setReconNote] = useState<string | null>(null);

  // Fixed income: FD / RD / PPF / EPF / gratuity. A ledger of movements, not a
  // single overwritten number — see fixedIncome.ts for why.
  const [fi, setFi] = useState<{ entries: FiEntry[]; summary: FiSummary; growthRate: number } | null>(null);
  const [fiDate, setFiDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [fiInstrument, setFiInstrument] = useState<string>('FD');
  const [fiLabel, setFiLabel] = useState('');
  const [fiAmount, setFiAmount] = useState('');
  const [fiKind, setFiKind] = useState<'deposit' | 'withdrawal'>('deposit');
  const [fiSaving, setFiSaving] = useState(false);

  // CAS upload. The file and password are component state only — never sent
  // anywhere, never persisted. See casPdfClient.ts.
  const [casFile, setCasFile] = useState<File | null>(null);
  const [casPassword, setCasPassword] = useState('');
  const [casBusy, setCasBusy] = useState(false);

  // 🔴 HDFC Sky session — REACT STATE ONLY, never persisted anywhere.
  // Unlike INDmoney, this session comes from the trading API and carries no
  // declared read-only scope, so it is treated as order-capable: held in
  // memory for one sync and gone when the tab closes. See hdfcSkyMcp.ts.
  const [hdfcSession, setHdfcSession] = useState<string | null>(null);
  const [hdfcBusy, setHdfcBusy] = useState(false);
  const [hdfcReport, setHdfcReport] = useState<string | null>(null);
  const [casPrompt, setCasPrompt] = useState<{ show: boolean; daysUntilDue: number; reason: string } | null>(null);
  const [casReport, setCasReport] = useState<
    {
      message: string;
      imported: number;
      // folioNo is carried because a statement block is per FOLIO: one scheme
      // held under two folios yields two blocks sharing an ISIN. Without it
      // the reader cannot tell which folio a message refers to.
      refused: { isin: string; folioNo: string | null; schemeName: string; problem: string }[];
    } | null
  >(null);
  const [importReport, setImportReport] = useState<{
    imported?: number;
    found?: number;
    needsReview?: { schemeName: string; units: number; reason: string }[];
    message?: string;
    note?: string;
    error?: string;
  } | null>(null);

  const [schemeName, setSchemeName] = useState('');
  const [isin, setIsin] = useState('');
  const [folioNo, setFolioNo] = useState('');
  const [units, setUnits] = useState('');
  const [costBasis, setCostBasis] = useState('');

  useEffect(() => {
    if (!loading && !user) {
      toast.error('Please log in to continue.');
      offlineSafeNavigate(router, '/', { replace: true });
      return;
    }
    if (!loading && user && user.role !== 'admin') {
      toast.error('You do not have permission to view this page.');
      offlineSafeNavigate(router, '/controller?reason=unauthorized', { replace: true });
      return;
    }
    if (!loading && user && !hasInvestmentsAccess(user)) {
      toast.error('Investment Horizon access is required. Ask the Admin to grant it in Access Control.');
      offlineSafeNavigate(router, '/controller?reason=restricted', { replace: true });
    }
  }, [user, loading, router]);

  /** Ask the server whether the 6-month prompt is due. */
  const loadCasPrompt = useCallback(async (missingDates: number) => {
    try {
      const { ok, body } = await fetchJsonWithRetry<{ state: { show: boolean; daysUntilDue: number; reason: string } }>(
        `/api/investments/cas-reminder?missingDates=${missingDates}`,
      );
      if (ok && body?.state) setCasPrompt(body.state);
    } catch {
      // Silent. If we can't tell, the prompt simply doesn't render — better
      // than showing an upload box the server may not accept from.
    }
  }, []);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      // Retries a cold-start Firestore blip. The route answers 200 with a
      // `ledgerError` rather than a 5xx, so the status code alone cannot tell
      // success from failure — hence the explicit soft-failure test.
      const { body } = await fetchJsonWithRetry<HoldingsResponse>('/api/investments/holdings', {
        isSoftFailure: (b) => !!(b as HoldingsResponse | null)?.ledgerError,
      });
      if (body) {
        setData(body);
        // The prompt depends on how many holdings lack dates, so it can only
        // be resolved after the ledger is known.
        void loadCasPrompt(body.coverage?.taxUnavailable?.length ?? 0);
      } else toast.error('Could not load holdings.');
    } catch {
      toast.error('Could not load holdings.');
    } finally {
      setBusy(false);
    }
  }, [loadCasPrompt]);

  // Async IIFE rather than calling load(), which sets state synchronously —
  // see PROJECT_MEMORY §19. Depends on user?.email (stable), not user.
  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    (async () => {
      try {
        // Same retry and soft-failure test as load(). This path had neither —
        // it is the INITIAL fetch, so it was the one most exposed to the cold
        // Firestore read, and the one whose failure rendered as an empty
        // portfolio.
        const { body } = await fetchJsonWithRetry<HoldingsResponse>('/api/investments/holdings', {
          isSoftFailure: (b) => !!(b as HoldingsResponse | null)?.ledgerError,
        });
        if (cancelled || !body) return;
        setData(body);
        // Resolved only after the ledger is known — the prompt depends on how
        // many holdings still lack acquisition dates.
        void loadCasPrompt(body.coverage?.taxUnavailable?.length ?? 0);
      } catch {
        if (!cancelled) toast.error('Could not load holdings.');
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- user?.email is intentional
  }, [loading, user?.email, loadCasPrompt]);

  // Connection status is fetched UP FRONT, not inside the click handler.
  // window.open() must run synchronously within a user gesture — after an
  // await the browser has consumed the activation and silently blocks the
  // popup. Knowing the state beforehand is what makes the click synchronous.
  /** Preview planned vs actual. Writes nothing. */
  const previewReconcile = async () => {
    if (!thisMonth) return;
    setReconBusy(true);
    setReconNote(null);
    try {
      // Retried: this is a READ, and a cold Firestore read in this project
      // fails transiently often enough that a single 502 would look like a
      // reconciliation failure (rule 36). The COMMIT below is deliberately not
      // retried — a retried write can apply twice.
      const { ok, body } = await fetchJsonWithRetry<{ result: ReconcileResult; error?: string }>(
        `/api/investments/contributions/reconcile?month=${thisMonth.month}`,
      );
      if (!ok || !body?.result) { toast.error(body?.error || 'Could not reconcile just now.'); return; }
      setRecon(body.result);
    } catch {
      toast.error('Could not reconcile.');
    } finally {
      setReconBusy(false);
    }
  };

  /** Marks the month reconciled. The server refuses when anything is unverified. */
  const commitReconcile = async () => {
    if (!thisMonth) return;
    setReconBusy(true);
    try {
      const res = await fetch('/api/investments/contributions/reconcile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ month: thisMonth.month }),
      });
      const j = await res.json();
      if (j.result) setRecon(j.result as ReconcileResult);
      if (res.ok && j.reconciled) {
        toast.success(`${thisMonth.month} reconciled against INDmoney.`);
        setReconNote(null);
        setThisMonth({ ...thisMonth, reconciliation: 'reconciled' });
      } else {
        // Quote the server's own reason (rule 41) rather than a generic failure.
        setReconNote(j?.message || j?.error || 'Could not mark this month reconciled.');
      }
    } catch {
      setReconNote('Could not mark this month reconciled.');
    } finally {
      setReconBusy(false);
    }
  };

  // This month's saved contribution.
  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/investments/contributions', { cache: 'no-store' });
        const j = await res.json();
        // A failed read leaves this null, so the segment simply does not render
        // rather than claiming nothing was contributed (rule 36).
        if (!cancelled) {
          if (res.ok && Array.isArray(j.records)) {
            const m = monthKey(new Date());
            setThisMonth((j.records as ContributionRecord[]).find((r) => r.month === m) ?? null);
            setContribState('ok');
          } else {
            setContribState('error');
          }
        }
      } catch {
        if (!cancelled) setContribState('error');
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- user?.email is intentional
  }, [loading, user?.email]);

  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/investments/indmoney/status', { cache: 'no-store' });
        const j = await res.json();
        if (!cancelled) {
          setIndConnected(res.ok ? Boolean(j.connected) : null);
          if (res.ok && j.signal) setSignal(j.signal as IndSignal);
        }
      } catch {
        if (!cancelled) setIndConnected(null);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- user?.email is intentional
  }, [loading, user?.email]);

  const dismissCas = useCallback(async (action: 'dismissed' | 'uploaded' = 'dismissed') => {
    setCasPrompt({ show: false, daysUntilDue: 182, reason: `recently_${action}` });
    try {
      await fetch('/api/investments/cas-reminder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
    } catch {
      // The clock not resetting means the prompt returns next visit, which is
      // the safe direction to fail.
    }
  }, []);

  /**
   * Reads the CAS, entirely in this browser.
   *
   * 🔐 Neither the file nor the password is ever sent anywhere. Only the
   * allowlisted rows go to the server — no name, PAN, address or nominee.
   * Both are cleared the moment the read finishes, pass or fail.
   */
  const uploadCas = useCallback(async () => {
    if (!casFile) return;
    setCasBusy(true);
    setCasReport(null);
    try {
      const name = casFile.name.toLowerCase();
      const isSheet = name.endsWith('.xlsx') || name.endsWith('.xls');
      const isCsv = name.endsWith('.csv');

      // ── HDFC demat: a HOLDINGS snapshot, not a transaction history ──
      // These state what is held today with no dates, so they set units, cost
      // basis and price — and never produce lots. Handled before the lot-based
      // path because nothing below it applies.
      if (isSheet || isCsv) {
        const sheetRows = isCsv ? [] : await readXlsxRows(casFile);
        const csvText = isCsv ? await casFile.text() : '';
        // CSV rows are parsed properly and handed to the same content-based
        // detector as a spreadsheet, rather than sniffed with a substring.
        // Three demat layouts exist now and they differ by header, not by
        // extension.
        const csvRows = isCsv
          ? csvText.split(String.fromCharCode(10)).filter(Boolean).map((l) => splitCsvLine(l.replace(/"/g, '')))
          : [];
        const kind = isCsv ? detectSpreadsheetFormat(csvRows) : detectSpreadsheetFormat(sheetRows);

        if (kind === 'hdfc_demat' || kind === 'cdsl_demat') {
          const demat =
            kind === 'cdsl_demat' ? parseCdslBoDetails(csvText)
            : isCsv ? parseHdfcDematCsv(csvText)
            : parseHdfcDematXlsx(sheetRows);
          if (demat.length === 0) {
            setCasReport({ message: 'No holdings could be read from that file.', imported: 0, refused: [] });
            return;
          }
          // A Sovereign Gold Bond arrives in the same demat file as the
          // equities but is a different asset class with a different tax
          // regime, so it is filed under its own form rather than swelling the
          // stocks figure.
          const isSgbName = (n: string) => {
            const t = n.toLowerCase();
            return t.includes('sgb') || t.includes('sovereign gold') || (t.includes('govt of india') && t.includes('gold'));
          };
          const rows = demat
            .filter((d) => d.price !== null && d.price > 0)
            .map((d) => ({
              isin: d.key,
              schemeName: d.name,
              form: isSgbName(d.name) ? 'SGB' : 'EQUITY',
              units: d.qty,
              costBasis: d.costBasis,
              lastPrice: d.price,
              asOf: new Date().toISOString().slice(0, 10),
              source: 'manual',
            }));
          const skipped = demat.filter((d) => !(d.price !== null && d.price > 0));

          const res = await fetch('/api/investments/holdings', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rows }),
          });
          const json = await res.json();
          if (!res.ok) {
            setCasReport({ message: `Read ${demat.length} holding(s), but saving failed: ${json.error ?? 'unknown error'}`, imported: 0, refused: [] });
            return;
          }
          const withIsin = rows.filter((r) => /^IN/.test(r.isin)).length;
          setCasReport({
            message:
              `Imported ${rows.length} HDFC demat holding(s)` +
              (withIsin < rows.length ? `; ${rows.length - withIsin} had no ISIN and were keyed by name.` : '.'),
            imported: rows.length,
            refused: skipped.map((d) => ({ isin: d.key, folioNo: null, schemeName: d.name, problem: 'No price given, so it could not be valued.' })),
          });
          toast.success(`Imported ${rows.length} Indian stock holding(s).`);
          await load();
          return;
        }
      }

      // ── Read, and decide what this file actually IS ──
      // Format is detected from CONTENT, not the filename, so a renamed file
      // is never parsed as something it isn't. The three layouts differ in
      // every respect that matters — date format, column order, whether
      // balances exist at all — so assuming one would silently yield zero
      // rows from the other two.
      let blocks;
      let format;
      if (isSheet) {
        format = 'groww_orders' as const;
        blocks = parseGrowwOrders(await readXlsxRows(casFile));
      } else {
        const { text } = await extractCasText(casFile, casPassword);
        format = detectStatementFormat({ text, fileName: casFile.name });

        // 🔴 TRY BOTH PDF PARSERS AND KEEP WHICHEVER ACTUALLY WORKS.
        //
        // Detection alone was not enough: a CAMS-issued CAS looks far more
        // like their ELSS statement (dd-MMM-yyyy dates, numbers BEFORE the
        // description) than like the layout the CAS parser was written for
        // (dd-mm-yyyy, description first). Detecting "cas" then running only
        // the CAS parser refused every block and imported nothing — a silent
        // total failure caused by a format guess, which is the §39 mistake
        // again.
        //
        // Running both costs milliseconds on already-extracted text, and the
        // result is self-evidently checkable: whichever yields more usable
        // lots read the file correctly. No guess survives contact with that.
        const asCas = parseCasText(text).blocks;
        const asElss = parseElssText(text);
        const score = (bs: typeof asCas) =>
          bs.filter((b) => b.reconciles).reduce((n, b) => n + b.lots.length, 0);
        if (score(asElss) > score(asCas)) {
          blocks = asElss;
          format = 'elss';
        } else {
          blocks = asCas;
          if (format === 'unknown' && score(asCas) > 0) format = 'cas';
        }
      }

      const ledgerRows = (data?.holdings ?? []).map((h) => ({ isin: h.isin, schemeName: h.schemeName }));
      const unitsByIsin = new Map((data?.holdings ?? []).map((h) => [h.isin, h.units.value]));

      // One entry per SCHEME. See the grouping note below.
      const byIsin = new Map<string, { isin: string; schemeName: string; units: number; lots: typeof blocks[number]['lots'] }>();
      const refused: { isin: string; folioNo: string | null; schemeName: string; problem: string }[] = [];

      for (const b of blocks) {
        if (!b.reconciles || b.lots.length === 0) {
          refused.push({ isin: b.isin || b.schemeName, folioNo: b.folioNo, schemeName: b.schemeName, problem: b.problem ?? 'Not usable.' });
          continue;
        }

        // Groww's sheet carries no ISIN, so the scheme is matched against the
        // user's OWN holdings — a set of ~15 — rather than AMFI's 13,000.
        let isin = b.isin;
        if (!isin) {
          const m = matchSchemeToLedger(b.schemeName, ledgerRows);
          if (!m) {
            refused.push({
              isin: b.schemeName,
              folioNo: b.folioNo,
              schemeName: b.schemeName,
              problem: 'No holding of this name is on record, so there is nothing to attach these transactions to.',
            });
            continue;
          }
          isin = m.isin;
        }

        // 🔴 Units are NOT taken from these files unless the statement states
        // a closing balance. A CAS does; the ELSS statement and Groww's sheet
        // do not, and both may omit transactions that happened elsewhere.
        // Overwriting units from an incomplete history would corrupt the
        // portfolio. Lots are contributed; units stay as they are, and
        // holdings.computeFlags() raises `incomplete_lot_history` when the
        // lots don't sum to the held units — which excludes that scheme from
        // tax rather than computing it wrongly.
        const held = unitsByIsin.get(isin);

        // 🔴 A STATEMENT MAY NOT INVENT A HOLDING YOU NO LONGER OWN.
        // A statement lists closed positions too. quant Large & Mid Cap was
        // bought and fully redeemed — the file carries its purchase, and with
        // no closing balance to contradict it the units fell back to
        // "everything ever purchased", creating a 202.641-unit holding worth
        // ₹28,461 that does not exist and inflating the portfolio total.
        //
        // So: a scheme absent from the ledger is only admitted when the
        // statement STATES a closing balance. Purchases alone can never
        // establish what is currently held.
        if (held === undefined && b.closingBalance === null) {
          refused.push({
            isin,
            folioNo: b.folioNo,
            schemeName: b.schemeName,
            problem:
              'Not currently held, and this statement states no closing balance — so its purchases ' +
              'cannot show what (if anything) is left. Transactions skipped rather than reviving a closed position.',
          });
          continue;
        }

        const units = b.closingBalance ?? held ?? b.netUnits;

        // 🔴 GROUPED BY SCHEME, NOT PER BLOCK.
        // A statement block is per FOLIO, and one scheme can have several
        // (ICICI ELSS sits under 7771035 and 9945379). Sending a row each
        // would be summed by aggregateBySchemeAndSource() — and since every
        // row carries the SCHEME total, that doubles the units to 1,992.
        //
        // Folio numbers are deliberately NOT sent from these files: their
        // per-folio unit counts come from purchases only, so writing them into
        // `folios[]` would replace registrar figures with understated ones.
        // Folio detail stays with the CAS; these files contribute lots.
        const prior = byIsin.get(isin);
        if (prior) {
          prior.lots.push(...b.lots);
        } else {
          byIsin.set(isin, { isin, schemeName: b.schemeName, units, lots: [...b.lots] });
        }
      }

      const rows = [...byIsin.values()].map((g) => ({
        isin: g.isin,
        schemeName: g.schemeName,
        form: 'SOA',
        units: g.units,
        // REQUIRED by the route, and it was missing — every upload came back
        // `Row 1: asOf must be YYYY-MM-DD` and imported nothing, which read as
        // "the PDF could not be parsed" when parsing had produced 424 lots.
        // The statement's own latest transaction date is the honest as-of: it
        // is what this file actually knows, not when it happened to be read.
        asOf: g.lots.reduce((latest, l) => (l.acquiredOn > latest ? l.acquiredOn : latest), g.lots[0].acquiredOn),
        source: format === 'groww_orders' ? 'groww' : 'cas',
        lots: g.lots,
      }));

      if (rows.length === 0) {
        setCasReport({
          message:
            'Nothing could be imported from that file. ' +
            (blocks.length === 0
              ? 'No scheme sections were found — check this is a Detailed statement rather than a Summary.'
              : `Found ${blocks.length} scheme section(s) but none produced usable transactions. Reasons are listed below.`),
          imported: 0,
          refused,
        });
        return;
      }

      const res = await fetch('/api/investments/holdings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows }),
      });
      const json = await res.json();
      if (!res.ok) {
        // Say what the SERVER said. A generic "could not be saved" hid
        // `asOf must be YYYY-MM-DD` for an entire debugging round.
        setCasReport({
          message: `Read ${blocks.length} scheme(s) and ${blocks.reduce((n, b) => n + b.lots.length, 0)} transactions, but saving failed: ${json.error ?? 'unknown error'}`,
          imported: 0,
          refused,
        });
        return;
      }

      const lots = rows.reduce((n, r) => n + (r.lots as unknown[]).length, 0);
      const label =
        format === 'groww_orders' ? 'Groww order history'
        : format === 'elss' ? 'ELSS statement'
        : 'CAS';
      setCasReport({
        message: `Read the ${label}: ${rows.length} scheme(s), ${lots} transactions imported.`,
        imported: rows.length,
        refused,
      });
      toast.success('Statement imported.');
      await load();
      await dismissCas('uploaded');
    } catch (err) {
      if (err instanceof CasPasswordError) toast.error(err.message);
      else toast.error(err instanceof Error ? err.message : 'Could not read that file.');
    } finally {
      // Cleared on every path. The password's mitigation is minimal lifetime.
      setCasPassword('');
      setCasFile(null);
      setCasBusy(false);
    }
  }, [casFile, casPassword, data, load, dismissCas]);

  /**
   * Step 1 — open an HDFC Sky session and send the user to HDFC's own page.
   *
   * A popup, not an iframe, and for the same reason as INDmoney: brokers set
   * X-Frame-Options precisely so a wrapping page cannot watch you type. The
   * window is opened from the click itself, never after an await, or the
   * browser has already spent the user activation and blocks it silently.
   */
  const hdfcConnect = useCallback(() => {
    const popup = window.open('', 'hdfc_sky_login', 'width=520,height=760');
    if (!popup) {
      toast.error('Your browser blocked the popup — allow popups and try again.');
      return;
    }
    popup.document.write('<p style="font-family:sans-serif;padding:24px">Opening HDFC Sky sign-in…</p>');
    setHdfcBusy(true);
    setHdfcReport(null);
    (async () => {
      try {
        const res = await fetch('/api/investments/hdfcsky', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'login' }),
        });
        const j = await res.json();
        if (!res.ok || !j.loginUrl) {
          popup.close();
          toast.error(j.error || 'Could not start the HDFC Sky sign-in.');
          return;
        }
        setHdfcSession(j.sessionId);
        popup.location.href = j.loginUrl;
        toast('Sign in to HDFC Sky, then press "Import holdings".');
      } catch {
        popup.close();
        toast.error('Could not reach HDFC Sky.');
      } finally {
        setHdfcBusy(false);
      }
    })();
  }, []);

  /** Step 2 — read holdings on that session. The session is sent, never stored. */
  const hdfcImport = useCallback(async () => {
    if (!hdfcSession) return;
    setHdfcBusy(true);
    try {
      const res = await fetch('/api/investments/hdfcsky', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'import', sessionId: hdfcSession }),
      });
      const j = await res.json();
      if (res.status === 409) {
        setHdfcReport('Sign-in not completed yet — finish it in the HDFC Sky window, then try again.');
        return;
      }
      if (!res.ok) {
        setHdfcReport(j.error || 'Could not import from HDFC Sky.');
        return;
      }
      setHdfcReport(
        j.imported > 0
          ? `Imported ${j.imported} of ${j.found} holding(s) from HDFC Sky.`
          : j.message || 'Nothing was imported.',
      );
      if (j.imported > 0) {
        toast.success(`Imported ${j.imported} Indian stock holding(s).`);
        await load();
      }
    } catch {
      setHdfcReport('Could not reach HDFC Sky.');
    } finally {
      setHdfcBusy(false);
    }
  }, [hdfcSession, load]);

  const loadFi = useCallback(async () => {
    try {
      const { ok, body } = await fetchJsonWithRetry<{
        entries: FiEntry[]; summary: FiSummary; growthRate: number;
      }>('/api/investments/fixed-income');
      if (!ok || !body) return;
      setFi({ entries: body.entries ?? [], summary: body.summary, growthRate: body.growthRate });
    } catch {
      // Silent: the section renders its own empty state. A fixed-income read
      // failure must not disturb the holdings table above it.
    }
  }, []);

  // Initial fetch. Written inline rather than calling loadFi() so setFi only
  // ever runs AFTER an await — calling it directly trips the
  // set-state-synchronously-in-an-effect rule and can cascade renders.
  //
  // Depends on `user?.email` (a stable primitive), NOT the `user` object:
  // AuthContext's whoami poll hands back a brand-new object every 60s even when
  // nothing changed, so depending on `user` would refire this every minute.
  // Same trap already documented on the /investments page.
  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    (async () => {
      try {
        const { ok, body } = await fetchJsonWithRetry<{
          entries: FiEntry[]; summary: FiSummary; growthRate: number; error: string | null;
        }>('/api/investments/fixed-income', { isSoftFailure: (b) => !!(b as { error?: string } | null)?.error });
        if (!ok || !body) return;
        if (!cancelled) setFi({ entries: body.entries ?? [], summary: body.summary, growthRate: body.growthRate });
      } catch {
        // Silent — the section renders its own empty state.
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- user?.email is intentional, see above
  }, [loading, user?.email]);

  const addFiEntry = useCallback(async () => {
    const amount = Number(fiAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error('Enter an amount greater than zero.');
      return;
    }
    setFiSaving(true);
    try {
      const res = await fetch('/api/investments/fixed-income', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: fiDate, instrument: fiInstrument, label: fiLabel, kind: fiKind, amount }),
      });
      const j = await res.json();
      if (!res.ok) {
        // The server's message is specific (e.g. a withdrawal larger than the
        // balance) and worth showing verbatim rather than replacing.
        toast.error(j.error || 'Could not save that entry.');
        return;
      }
      setFiAmount('');
      setFiLabel('');
      toast.success(fiKind === 'deposit' ? 'Deposit recorded.' : 'Withdrawal recorded.');
      // Refresh BOTH: the sleeve's own table and the portfolio block at the
      // top, whose total includes fixed income. Refreshing only one leaves the
      // headline contradicting the row just added.
      await Promise.all([loadFi(), load()]);
    } catch {
      toast.error('Could not save that entry.');
    } finally {
      setFiSaving(false);
    }
  }, [fiAmount, fiDate, fiInstrument, fiLabel, fiKind, loadFi, load]);

  const removeFiEntry = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/investments/fixed-income?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) { toast.error('Could not remove that entry.'); return; }
      await Promise.all([loadFi(), load()]);
    } catch {
      toast.error('Could not remove that entry.');
    }
  }, [loadFi, load]);

  const addHolding = useCallback(async () => {
    if (!schemeName.trim()) { toast.error('Scheme name is required.'); return; }
    if (!/^IN[0-9A-Z]{10}$/i.test(isin.trim())) {
      toast.error('ISIN must be IN followed by 10 characters (e.g. INF200K01VT2).');
      return;
    }
    const u = Number(units);
    if (!Number.isFinite(u) || u < 0) { toast.error('Units must be a non-negative number.'); return; }

    setSaving(true);
    try {
      const res = await fetch('/api/investments/holdings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rows: [{
            schemeName: schemeName.trim(),
            isin: isin.trim().toUpperCase(),
            folioNo: folioNo.trim() || null,
            units: u,
            costBasis: costBasis.trim() === '' ? null : Number(costBasis),
            source: 'manual',
            asOf: new Date().toISOString().slice(0, 10),
            form: 'SOA',
          }],
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        toast.error(err.error || 'Could not save.');
        return;
      }
      setSchemeName(''); setIsin(''); setFolioNo(''); setUnits(''); setCostBasis('');
      await load();
      toast.success('Holding recorded.');
    } catch {
      toast.error('Could not save.');
    } finally {
      setSaving(false);
    }
  }, [schemeName, isin, folioNo, units, costBasis, load]);

  /** The import half — assumes a connection already exists. */
  const runImport = useCallback(async () => {
    setImporting(true);
    setImportReport(null);
    try {
      const res = await fetch('/api/investments/holdings/import-indmoney', { method: 'POST' });
      const json = await res.json();
      setImportReport(json);
      if (json.signal) setSignal(json.signal as IndSignal);
      if (res.ok && json.imported > 0) {
        toast.success(`Imported ${json.imported} holding(s) from INDmoney.`);
        await load();
      } else if (res.status === 409) {
        toast.error('INDmoney is not connected.');
      } else if (!res.ok) {
        toast.error(json.error || 'Import failed.');
      }
      return res.ok;
    } catch {
      toast.error('Import failed.');
      return false;
    } finally {
      setImporting(false);
    }
  }, [load]);

  /**
   * ONE button for the whole job: connect if needed, then import.
   *
   * Connecting and importing were separate buttons on separate pages, which
   * asked the user to understand an OAuth distinction that is not their
   * problem — they just want their INDmoney holdings in the app. Import is
   * tried first; only a 409 (not connected) opens the sign-in popup, and the
   * import then runs automatically once it reports success.
   *
   * A POPUP, not an iframe: INDmoney blocks framing of its login page with
   * X-Frame-Options, as every credible OAuth provider does — precisely so a
   * wrapping page cannot observe what you type. That is the protection
   * working, not an obstacle to route around.
   */
  /** Opens the sign-in popup. MUST stay synchronous — see openPopup note. */
  const openConnectPopup = useCallback(() => {
    const w = 520;
    const h = 720;
    const left = window.screenX + (window.outerWidth - w) / 2;
    const top = window.screenY + (window.outerHeight - h) / 2;
    const popup = window.open(
      '/api/investments/indmoney/authorize',
      'indmoney_oauth',
      `width=${w},height=${h},left=${left},top=${top}`,
    );
    if (!popup || popup.closed) {
      toast.error('Your browser blocked the popup — allow popups for localhost:3001 and try again.');
      return false;
    }
    toast('Sign in to INDmoney in the window that opened.');
    return true;
  }, []);

  /**
   * One button for the whole job: connect if needed, then import.
   *
   * 🔴 THIS HANDLER IS NOT ASYNC, AND MUST NOT BECOME ASYNC.
   * `window.open()` only succeeds while the browser still considers the call
   * part of a user gesture. An earlier version did `await fetch(...)` first
   * and opened the popup afterwards — by then the activation was spent and
   * the popup was blocked SILENTLY, with no error anywhere. That is why the
   * connection state is fetched on mount instead of being checked on click.
   *
   * A popup, not an iframe: INDmoney blocks framing of its login page with
   * X-Frame-Options, exactly so a wrapping page cannot observe what you type.
   */
  const syncIndmoney = useCallback(() => {
    if (indConnected === true) {
      void runImport();
      return;
    }
    // Not connected, or status unknown (Firestore unreachable) — offering the
    // sign-in is the safe default; re-authorising an already-connected
    // account simply refreshes the token.
    openConnectPopup();
  }, [indConnected, runImport, openConnectPopup]);

  // Result of the popup. Origin-checked: a message from anywhere other than
  // this app is ignored outright. On success the import runs immediately, so
  // the user never has to press a second button.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin) return;
      const d = e.data as { type?: string; status?: string } | null;
      if (!d || d.type !== 'indmoney-oauth') return;
      if (d.status === 'connected') {
        setIndConnected(true);
        toast.success('INDmoney connected — importing…');
        void runImport();
      } else {
        toast.error('INDmoney was not connected.');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [runImport]);

  const removeHolding = useCallback(async (key: string) => {
    try {
      const res = await fetch(`/api/investments/holdings?key=${encodeURIComponent(key)}`, { method: 'DELETE' });
      if (!res.ok) { toast.error('Could not remove.'); return; }
      await load();
    } catch {
      toast.error('Could not remove.');
    }
  }, [load]);

  if (loading || !user) {
    return (
      <AppShell>
        <div className="flex items-center justify-center h-64">
          <div className="text-navy-500 font-body animate-pulse">Loading…</div>
        </div>
      </AppShell>
    );
  }

  const cov = data?.coverage;

  return (
    <AppShell>
      <div className="pb-20 md:pb-0">
        <div className="rounded-card bg-navy-900 text-white overflow-hidden">

          {/* Masthead */}
          <div className="px-6 sm:px-8 pt-7 pb-6 border-b border-white/10">
            <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
              <div>
                <div className="h-px w-10 bg-gold-400 mb-4" />
                <nav aria-label="Breadcrumb">
                  <ol className="flex flex-wrap items-center gap-2 font-body text-[10px] uppercase tracking-[0.18em]">
                    {TRAIL.map((crumb) => (
                      <li key={crumb.path} className="flex items-center gap-2">
                        <button
                          onClick={() => offlineSafeNavigate(router, crumb.path)}
                          className="text-white/40 hover:text-white/80 transition-colors"
                        >
                          {crumb.label}
                        </button>
                        <span className="text-white/20" aria-hidden>&rsaquo;</span>
                      </li>
                    ))}
                    <li className="text-white/70" aria-current="page">Holdings</li>
                  </ol>
                </nav>
                <div className="flex items-center gap-3 mt-2">
                  <h1 className="font-display text-[28px] sm:text-[34px] font-semibold leading-tight">
                    Holdings ledger
                  </h1>
                  <HideAmountsToggle hidden={amountsHidden} onToggle={toggleAmounts} />
                </div>
              </div>
              <button
                onClick={() => offlineSafeNavigate(router, '/investments')}
                className="self-start sm:self-auto px-4 py-2 rounded-full border border-white/15 text-white/70 font-body text-xs hover:border-white/40 hover:text-white transition-colors"
              >
                ← Investment Horizon
              </button>
            </div>
          </div>

          {/* ── The three sleeves ────────────────────────────────────────
              Indian mutual funds, US stocks/ETFs and fixed income are shown as
              three INDEPENDENT figures because that is what they are: separate
              records, valued by different sources (AMFI NAV / INDmoney price /
              compounded contributions), stored in different collections.
              Interest credited on an FD cannot move the MF figure and a NAV
              move cannot touch the FD figure. Only the total combines them —
              which is exactly why the total is visually separated below rather
              than sitting as a fourth peer in the same row. */}
          {data && (
            <div className="px-6 sm:px-8 py-6 border-b border-white/10">
              {/* Total FIRST, then the three sleeves that make it up.
                  Deliberately top-down: the portfolio total is the number the
                  user came for, and the sleeves explain it. Leading with the
                  parts made the reader assemble the answer themselves. */}
              <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3">
                <div>
                  <div className="flex items-center gap-1.5">
                    <Micro>Total portfolio</Micro>
                    <span className="px-1.5 py-px rounded bg-white/10 text-white/50 font-body text-[9px] uppercase tracking-wider">
                      computed
                    </span>
                  </div>
                  <div className="font-display text-3xl font-semibold tabular-nums mt-1.5">
                    {inr(data.portfolio.totalInr)}
                  </div>
                </div>
              </div>

              {/* A sleeve that could not be read makes the total UNDERSTATE the
                  portfolio. Saying so is the difference between a total that is
                  incomplete and one that is quietly wrong. */}
              {data.portfolio.totalIsPartial && (
                <p className="font-body text-xs text-amber-300/80 mt-3">
                  {data.portfolio.fixedIncomeError ??
                    'A sleeve could not be read, so this total is incomplete rather than final.'}
                </p>
              )}

              <div className="mt-5 pt-5 border-t border-white/10">
                <Micro>Broken down by sleeve</Micro>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-px mt-4 rounded-xl overflow-hidden bg-white/[0.06]">
                  {[
                    {
                      label: 'Indian mutual funds',
                      value: data.portfolio.indiaMfInr,
                      sub: `${data.portfolio.indiaMfCount} scheme${data.portfolio.indiaMfCount === 1 ? '' : 's'} · units × AMFI NAV`,
                      accent: 'text-gold-400',
                    },
                    {
                      label: 'Indian stocks',
                      value: data.portfolio.indiaEquityInr,
                      sub: `${data.portfolio.indiaEquityCount} holding${data.portfolio.indiaEquityCount === 1 ? '' : 's'} · qty × last price`,
                      accent: 'text-amber-300',
                    },
                    {
                      label: 'Sovereign Gold Bonds',
                      value: data.portfolio.sgbInr,
                      sub: `${data.portfolio.sgbCount} holding${data.portfolio.sgbCount === 1 ? '' : 's'} · gold, tax-free at maturity`,
                      accent: 'text-yellow-300',
                    },
                    {
                      label: 'US stocks & ETFs',
                      value: data.portfolio.usInr,
                      sub: `${data.portfolio.usCount} holding${data.portfolio.usCount === 1 ? '' : 's'} · units × INDmoney price`,
                      accent: 'text-sky-300',
                    },
                    {
                      label: 'Fixed income',
                      value: data.portfolio.fixedIncomeInr,
                      sub: 'FD, RD, PPF, EPF · contributions + 6% accrued',
                      accent: 'text-emerald-300',
                    },
                  ].map((s) => (
                    <div key={s.label} className="bg-navy-900 px-5 py-4">
                      <div className="font-body text-[10px] uppercase tracking-[0.16em] text-white/40">
                        {s.label}
                      </div>
                      <div className={`font-display text-xl font-semibold tabular-nums mt-1.5 ${s.accent}`}>
                        {s.value === null ? <span className="text-white/25">unavailable</span> : inr(s.value)}
                      </div>
                      <div className="font-body text-[10px] text-white/30 mt-1">{s.sub}</div>
                    </div>
                  ))}
                </div>

                {/* ── This month's saved contribution ──────────────────────
                    Sits under the sleeve breakdown because that is where the
                    reader is already asking "what is in each sleeve" — this
                    answers "and what did I just add to them".

                    🔴 These are CONTRIBUTIONS, not holdings. The figures above
                    come from a registrar or a live price; these are what the
                    user decided to put in and have not yet been verified
                    against a statement. The heading says so, because a rupee
                    figure sitting under a portfolio breakdown will otherwise be
                    read as owned. */}
                {/* Nothing saved for this month yet. Shown rather than
                    rendering nothing at all: an absent section is
                    indistinguishable from a feature that does not exist, and
                    the user reasonably asked where it had gone. Only rendered
                    on a SUCCESSFUL read — after a failed one this would tell
                    them to redo work they may already have done. */}
                {contribState === 'ok' && !thisMonth && (
                  <div className="mt-5 pt-5 border-t border-white/10">
                    <Micro>Added this month</Micro>
                    <p className="font-body text-[11px] text-white/35 mt-1.5 leading-relaxed max-w-2xl">
                      {/* Explicit {' '}: JSX dropped the literal space after the
                          expression, rendering "2026-08yet". */}
                      Nothing saved for {monthKey(new Date())}{' '}
                      yet. Set this month&apos;s amounts on
                      the Investment Horizon page and press{' '}
                      <span className="text-white/55">Save this month</span> — what you record will
                      appear here, kept separate from the holdings above until you reconcile it
                      against INDmoney.
                    </p>
                    <button
                      onClick={() => offlineSafeNavigate(router, '/investments')}
                      className="mt-2 font-body text-xs text-gold-400/80 hover:text-gold-400 transition-colors"
                    >
                      go to Investment Horizon →
                    </button>
                  </div>
                )}

                {thisMonth && thisMonth.rows.length > 0 && (() => {
                  // ── The month's lifecycle ──────────────────────────────
                  //   nothing saved      -> empty state (above)
                  //   saved              -> "Added this month"
                  //   edited             -> "Modified since last save"
                  //   reconciled         -> "This month reconciled" (collapsed)
                  //   topped up after    -> "Added since reconciled" (delta only)
                  const isReconciled = thisMonth.reconciliation === 'reconciled';
                  const confirmedInr = thisMonth.rows.reduce((a, r) => a + (r.reconciledAmountInr ?? 0), 0);
                  // Outstanding is what a reconciliation would still look for.
                  // After a top-up it is the DELTA, never the row's full amount.
                  const outstandingRows = thisMonth.rows
                    .map((r) => ({ row: r, outstanding: r.amountInr - (r.reconciledAmountInr ?? 0) }))
                    .filter((x) => x.outstanding > 0);
                  const outstandingInr = outstandingRows.reduce((a, x) => a + x.outstanding, 0);
                  const toppedUpAfterReconcile = !isReconciled && confirmedInr > 0;
                  const firstSave = thisMonth.revision <= 1;
                  // Which rows to LIST. Reconciled: none — the month is settled
                  // and its detail is noise. Topped up after reconciling: only
                  // the rows with something outstanding, since the rest is
                  // already counted in the sleeves above.
                  const listedRows = isReconciled
                    ? []
                    : toppedUpAfterReconcile
                      ? outstandingRows.map((x) => ({
                          ...x.row,
                          amountInr: x.outstanding,
                          // 🔴 No from-to arrow in the delta view. The figure
                          // shown is an OUTSTANDING AMOUNT, not a new level, so
                          // pairing it with the previous full amount rendered
                          // "₹26,666 → ₹3,811" — which reads as the contribution
                          // being cut, when it actually rose. Two different
                          // quantities must never share one arrow.
                          previousAmountInr: null,
                        }))
                      : thisMonth.rows;
                  const bySleeve: Record<string, typeof thisMonth.rows> = {};
                  for (const r of listedRows) (bySleeve[r.sleeve] ??= []).push(r);
                  const SLEEVE_LABEL: Record<string, string> = {
                    india: 'Indian mutual funds',
                    us_etf: 'US ETFs',
                    us_stock: 'US stocks',
                  };
                  const total = thisMonth.rows.reduce((a, r) => a + r.amountInr, 0);

                  return (
                    <div className="mt-5 pt-5 border-t border-white/10">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <Micro>
                          {isReconciled
                            ? 'This month reconciled'
                            : toppedUpAfterReconcile
                              ? 'Added since reconciled'
                              : firstSave
                                ? 'Added this month'
                                : 'Modified since last save'}
                        </Micro>
                        <span className="font-body text-sm tabular-nums text-white/70">
                          {/* Once reconciled the meaningful figure is the CONFIRMED
                              total; after a later top-up it is the outstanding
                              delta, not the month's full amount, which is already
                              partly in the holdings above. */}
                          {isReconciled ? inr(confirmedInr) : toppedUpAfterReconcile ? inr(outstandingInr) : inr(total)}
                        </span>
                      </div>
                      <p className="font-body text-[11px] text-white/35 mt-1.5 leading-relaxed max-w-2xl">
                        {isReconciled ? (
                          <>
                            {thisMonth.month} is confirmed against INDmoney
                            {thisMonth.reconciledAt
                              ? ` on ${new Date(thisMonth.reconciledAt).toLocaleDateString('en-IN')}`
                              : ''}
                            . This money is now part of the sleeve figures above. Change the plan for
                            this month and only the difference will need reconciling.
                          </>
                        ) : toppedUpAfterReconcile ? (
                          <>
                            {inr(confirmedInr)} was already reconciled for {thisMonth.month} and is
                            counted in the sleeve figures above. Only the {inr(outstandingInr)} added
                            since is shown here, and only that needs reconciling.
                          </>
                        ) : (
                          <>
                            Saved for {thisMonth.month} from the contribution plan — what you decided
                            to invest, not yet checked against what actually went in. It is not
                            counted in the sleeve figures above.
                          </>
                        )}
                      </p>

                      <div className={listedRows.length > 0 ? 'mt-3 space-y-3' : 'hidden'}>
                        {Object.entries(bySleeve).map(([sleeve, rows]) => (
                          <div key={sleeve}>
                            <div className="font-body text-[10px] uppercase tracking-[0.16em] text-white/30">
                              {SLEEVE_LABEL[sleeve] ?? sleeve}
                            </div>
                            <div className="mt-1.5 space-y-1">
                              {rows.map((r) => {
                                const ignored = ignoredDeltas.includes(r.key);
                                const showDelta = r.previousAmountInr != null && !ignored;
                                return (
                                  <div
                                    key={r.key}
                                    className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5"
                                  >
                                    <span className="font-body text-xs text-white/60 min-w-0 flex-1 truncate">
                                      {r.schemeName}
                                    </span>
                                    <span className="font-body text-xs tabular-nums text-white/80 shrink-0">
                                      {showDelta && (
                                        <span className="text-white/35 mr-1.5">
                                          {inr(r.previousAmountInr as number)} →
                                        </span>
                                      )}
                                      {inr(r.amountInr)}
                                      {showDelta && (
                                        <button
                                          onClick={() => setIgnoredDeltas((p) => [...p, r.key])}
                                          title="Hide this change"
                                          className="ml-2 font-body text-[10px] text-white/30 hover:text-white/70 transition-colors"
                                        >
                                          ignore
                                        </button>
                                      )}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        ))}
                      </div>

                      {/* ── Reconcile: planned vs actual ────────────────
                          Compares each fund's cost basis now against what it
                          was when the plan was saved. Cost basis moves only
                          when money goes in — market value moves with NAV, and
                          reconciling against that would confirm contributions
                          that never happened. */}
                      <div className="mt-4 pt-4 border-t border-white/[0.08]">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                          {thisMonth.reconciliation === 'reconciled' ? (
                            <span className="font-body text-[11px] text-emerald-300/80">
                              Reconciled against INDmoney
                              {thisMonth.reconciledAt
                                ? ` on ${new Date(thisMonth.reconciledAt).toLocaleDateString('en-IN')}`
                                : ''}
                            </span>
                          ) : (
                            <button
                              onClick={previewReconcile}
                              disabled={reconBusy}
                              className="font-body text-xs text-gold-400/80 hover:text-gold-400 disabled:opacity-40 transition-colors"
                            >
                              {reconBusy ? 'checking…' : recon ? 'check again' : 'Reconcile against INDmoney'}
                            </button>
                          )}
                        </div>

                        {recon && (
                          <div className="mt-3">
                            <p className="font-body text-[11px] text-white/45 leading-relaxed max-w-2xl">
                              {recon.summary}
                            </p>

                            <div className="mt-2 space-y-1">
                              {recon.rows.map((r) => {
                                const tone =
                                  r.verdict === 'matched' ? 'text-emerald-300/80'
                                  : r.verdict === 'cannot_check' ? 'text-white/35'
                                  : r.verdict === 'redemption_suspected' ? 'text-danger'
                                  : 'text-amber-300/85';
                                return (
                                  <div key={r.key} className="flex flex-wrap items-baseline justify-between gap-x-3">
                                    <span className="font-body text-[11px] text-white/55 min-w-0 flex-1 truncate">
                                      {r.schemeName}
                                    </span>
                                    <span className="font-body text-[11px] tabular-nums shrink-0">
                                      <span className="text-white/35">planned {inr(r.plannedInr)}</span>
                                      <span className="text-white/25"> · </span>
                                      <span className={tone}>
                                        {r.actualInr === null ? 'not checkable' : `actual ${inr(Math.round(r.actualInr))}`}
                                      </span>
                                    </span>
                                  </div>
                                );
                              })}
                            </div>

                            {/* Every non-matching row states WHY, once. */}
                            {recon.rows.some((r) => r.verdict !== 'matched') && (
                              <div className="mt-2 space-y-1">
                                {recon.rows
                                  .filter((r) => r.verdict !== 'matched')
                                  .map((r) => (
                                    <div key={`${r.key}-note`} className="font-body text-[10px] text-white/30 leading-relaxed">
                                      · <span className="text-white/45">{r.schemeName}</span> — {r.note}
                                    </div>
                                  ))}
                              </div>
                            )}

                            {thisMonth.reconciliation !== 'reconciled' && (
                              <button
                                onClick={commitReconcile}
                                disabled={reconBusy}
                                className="mt-3 font-body text-xs text-gold-400/80 hover:text-gold-400 disabled:opacity-40 transition-colors"
                              >
                                {reconBusy ? 'marking…' : `Mark ${thisMonth.month} reconciled`}
                              </button>
                            )}

                            {reconNote && (
                              <p className="font-body text-[11px] text-amber-300/80 mt-2 leading-relaxed max-w-2xl">
                                {reconNote}
                              </p>
                            )}
                          </div>
                        )}
                      </div>

                      {ignoredDeltas.length > 0 && (
                        <button
                          onClick={() => setIgnoredDeltas([])}
                          className="mt-3 font-body text-[11px] text-gold-400/80 hover:text-gold-400 transition-colors"
                        >
                          Show {ignoredDeltas.length} hidden change{ignoredDeltas.length === 1 ? '' : 's'}
                        </button>
                      )}
                    </div>
                  );
                })()}
              </div>
            </div>
          )}

          {/* NAV provenance */}
          <div className="px-6 sm:px-8 py-6 border-b border-white/10">
            <div className="flex flex-wrap items-start gap-x-10 gap-y-4">
              <div>
                <div className="flex items-center gap-1.5">
                  <Micro>Market holdings</Micro>
                  <span className="px-1.5 py-px rounded bg-white/10 text-white/50 font-body text-[9px] uppercase tracking-wider">
                    computed
                  </span>
                </div>
                <div className="font-display text-2xl font-semibold tabular-nums mt-1">
                  {data ? inr(data.portfolio.marketInr) : '—'}
                </div>
                <p className="font-body text-[11px] text-white/30 mt-1">
                  India MF + US, priced live
                </p>
              </div>
              {data?.nav.source && (
                <div>
                  <Micro>NAV source</Micro>
                  <div className="font-body text-sm text-white/70 mt-1">{data.nav.source}</div>
                  {data.nav.asOf && <div className="font-body text-[11px] text-white/30">as of {data.nav.asOf}</div>}
                </div>
              )}
              <button
                onClick={load}
                disabled={busy}
                className="px-4 py-2 rounded-lg border border-white/15 text-white/70 font-body text-xs hover:border-white/40 disabled:opacity-40 transition-colors"
              >
                {busy ? 'Refreshing…' : 'Refresh'}
              </button>
              <button
                onClick={syncIndmoney}
                disabled={importing}
                className="px-4 py-2 rounded-lg bg-gold-400 text-navy-900 font-body text-xs font-semibold hover:bg-gold-500 disabled:opacity-40 transition-colors"
              >
                {importing
                  ? 'Syncing…'
                  : indConnected === true
                    ? 'Sync from INDmoney'
                    : 'Connect INDmoney'}
              </button>
            </div>

            {data?.nav.error && (
              <p className="font-body text-xs text-amber-300/80 mt-3">
                NAVs unavailable — values are not shown rather than estimated. ({data.nav.error})
              </p>
            )}
            {data?.ledgerError && (
              <p className="font-body text-xs text-amber-300/80 mt-3">{data.ledgerError}</p>
            )}
            {data && data.portfolio.unvaluedSchemes.length > 0 && (
              <p className="font-body text-xs text-amber-300/70 mt-3">
                {data.portfolio.unvaluedSchemes.length} holding(s) have no NAV match and are excluded
                from the total rather than estimated.
              </p>
            )}
          </div>

          {/* INDmoney feed status.
              Four INDEPENDENT lights, not one sentence. A single prose line
              used to describe connection, fetch, coverage and freshness all at
              once — and got it wrong, asserting "INDmoney returned no
              mutual-fund holdings. It may not expose them for this account."
              while the account held 18 funds. Each facet now answers exactly
              one question, and the overall light is the WORST of them, never
              an average. */}
          {signal && (
            <div className="px-6 sm:px-8 py-5 border-b border-white/10">
              <div className="flex items-center gap-2.5">
                <Lamp level={signal.level} />
                <Micro>INDmoney feed</Micro>
                <span className="font-body text-sm text-white/75">{signal.headline}</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2.5 mt-4">
                {signal.facets.map((f) => (
                  <div key={f.id} className="flex items-start gap-2.5">
                    <Lamp level={f.level} className="mt-[5px] shrink-0" />
                    <div className="min-w-0">
                      <div className="font-body text-[11px] uppercase tracking-[0.14em] text-white/40">
                        {f.label}
                      </div>
                      {/* Empty detail is intentional (see connectionFacet):
                          the lamp carries the state, so no line is rendered. */}
                      {f.detail && (
                        <div className="font-body text-xs text-white/65 mt-0.5">{f.detail}</div>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {importReport?.error && (
                <p className="font-body text-xs text-red-300/80 mt-4">{importReport.error}</p>
              )}
              {importReport?.note && (
                <p className="font-body text-[11px] text-white/35 mt-3 max-w-2xl">{importReport.note}</p>
              )}

              {/* Rows that could not be PROVEN are listed for a human rather
                  than written — a wrong ISIN attaches another fund's NAV to
                  your holding, which is worse than an unresolved row. */}
              {importReport?.needsReview && importReport.needsReview.length > 0 && (
                <div className="mt-4 rounded-lg border border-amber-400/30 bg-amber-400/5 px-4 py-3">
                  <div className="font-body text-[10px] uppercase tracking-[0.18em] text-amber-300/80">
                    Not imported — needs your eye ({importReport.needsReview.length})
                  </div>
                  <div className="mt-2 space-y-1.5">
                    {importReport.needsReview.map((r, i) => (
                      // Scheme names repeat across folios in INDmoney's payload,
                      // so the name alone is not a unique key.
                      <div key={`${r.schemeName}|${i}`} className="font-body text-[11px] text-white/50">
                        · <span className="text-white/75">{r.schemeName}</span> ({r.units} units) — {r.reason}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Coverage — a first-class output, not a debug log */}
          {cov && cov.total > 0 && (
            <div className="px-6 sm:px-8 py-6 border-b border-white/10">
              <Micro>Coverage</Micro>
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-x-8 gap-y-3 mt-3">
                {[
                  ['Holdings', cov.total],
                  // The count that answers "did my upload do anything?".
                  // Coverage previously stated only its INVERSE ("Units only"),
                  // so 678 imported transactions were invisible on the page.
                  ['With transactions', cov.total - cov.unitsOnly],
                  ['Full lot history', cov.withFullLotHistory],
                  ['Units only', cov.unitsOnly],
                  ['No cost basis', cov.missingCostBasis],
                ].map(([label, n]) => (
                  <div key={String(label)}>
                    <div className="font-body text-[11px] text-white/40">{label}</div>
                    <div className="font-display text-lg font-semibold tabular-nums">{n}</div>
                  </div>
                ))}
              </div>
              {/* One generic line instead of naming every holding. The list
                  repeated an identical reason 21 times, which buried the single
                  actionable point: upload a CAS. */}
              {/* Asked at most once every six months (casReminder.ts). A CAS is
                  reissued half-yearly at minimum, so asking more often than the
                  document even changes is noise — and a prompt that never
                  changes is one the user stops seeing. */}
              {cov.taxUnavailable.length > 0 && casPrompt?.show && (
                <div className="mt-4 rounded-lg border border-amber-400/25 bg-amber-400/[0.04] px-4 py-3.5">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <span className="font-body text-[11px] text-amber-300/85">
                      Upload CAS here for tax and lock-in.
                    </span>
                    <span className="font-body text-[10px] text-white/30">
                      {cov.missingDates > 0 && `${cov.missingDates} without dates`}
                      {cov.missingDates > 0 && cov.partialHistory > 0 && ' · '}
                      {cov.partialHistory > 0 && `${cov.partialHistory} with partial history`}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-end gap-3 mt-3">
                    <div>
                      <Micro>Statement (PDF)</Micro>
                      <input
                        type="file"
                        accept=".pdf,.xlsx,.xls,.csv,application/pdf"
                        onChange={(e) => setCasFile(e.target.files?.[0] ?? null)}
                        className="mt-1.5 block w-60 font-body text-xs text-white/60 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:bg-white/10 file:text-white/70 file:font-body file:text-xs hover:file:bg-white/15"
                      />
                    </div>
                    <div>
                      <Micro>Password</Micro>
                      <input
                        type="password"
                        value={casPassword}
                        onChange={(e) => setCasPassword(e.target.value)}
                        placeholder="PDF only"
                        disabled={!!casFile && /\.(xlsx?|csv)$/i.test(casFile.name)}
                        autoComplete="off"
                        className="mt-1.5 w-44 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 font-body text-sm outline-none focus:border-gold-400/60 transition-colors"
                      />
                    </div>
                    <button
                      onClick={uploadCas}
                      disabled={casBusy || !casFile}
                      className="px-4 py-2 rounded-lg bg-gold-400 text-navy-900 font-body text-xs font-semibold hover:bg-gold-500 disabled:opacity-40 transition-colors"
                    >
                      {casBusy ? 'Reading…' : 'Read statement'}
                    </button>
                    <button
                      onClick={() => dismissCas()}
                      disabled={casBusy}
                      className="font-body text-xs text-white/35 hover:text-white/60 disabled:opacity-40 transition-colors"
                    >
                      Not now
                    </button>
                  </div>

                  <p className="font-body text-[10px] text-white/30 mt-2.5 max-w-2xl leading-relaxed">
                    The file and password stay on this device — only dates, units and NAVs are saved.
                    Accepts a <span className="text-white/50">Detailed CAS</span> (PDF, since
                    inception), a <span className="text-white/50">CAMS ELSS statement</span> (PDF),
                    or a <span className="text-white/50">Groww order history</span> (.xlsx). Only a
                    CAS sets unit counts — the other two add dates without touching your balances.
                  </p>

                  {casReport && (
                    <div className="mt-3 font-body text-[11px] space-y-1">
                      <div className={casReport.imported > 0 ? 'text-emerald-300/85' : 'text-amber-300/85'}>
                        {casReport.message}
                      </div>
                      {/* Keyed on ISIN + folio + index, NOT ISIN alone. A
                          statement block is per FOLIO, so one scheme under two
                          folios produced two children with the same key —
                          React then drops or duplicates one of them. */}
                      {casReport.refused.map((r, i) => (
                        <div key={`${r.isin}|${r.folioNo ?? ''}|${i}`} className="text-white/40">
                          · <span className="text-white/60">{r.schemeName}</span>
                          {r.folioNo && <span className="text-white/30"> (folio {r.folioNo})</span>} — {r.problem}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Suppressed, but say so — a silent absence looks like the app
                  forgot the holdings still lack dates. */}
              {cov.taxUnavailable.length > 0 && casPrompt && !casPrompt.show && (
                <p className="font-body text-[11px] text-white/30 mt-4">
                  {/* Stated separately: "no dates at all" and "dates, but not a
                      complete history" need different actions, and merging them
                      claimed holdings had no dates when they plainly did. */}
                  {cov.missingDates > 0 && `${cov.missingDates} holding(s) have no acquisition dates`}
                  {cov.missingDates > 0 && cov.partialHistory > 0 && '; '}
                  {cov.partialHistory > 0 && `${cov.partialHistory} have partial history`}
                  . Next CAS reminder in {casPrompt.daysUntilDue} days.{' '}
                  <button
                    onClick={() => setCasPrompt({ ...casPrompt, show: true })}
                    className="text-gold-400/70 hover:text-gold-400 transition-colors"
                  >
                    upload one now
                  </button>
                </p>
              )}
            </div>
          )}

          {/* The ledger */}
          <div className="px-6 sm:px-8 py-6 border-b border-white/10">
            <Micro>Recorded holdings</Micro>
            {/* 🔴 An UNREADABLE ledger must never render as an EMPTY one.
                This said "Nothing recorded yet" whenever a cold Firestore read
                failed — telling the user their portfolio was empty when the
                same endpoint returned 21 holdings a second later. Absence of
                data and failure to read it are different states, and only one
                of them is safe to state as fact. */}
            {data?.ledgerError ? (
              <p className="font-body text-sm text-amber-300/80 mt-3">
                {data.ledgerError} Your holdings are not shown — this is a loading problem, not an
                empty portfolio. Try Refresh.
              </p>
            ) : !data ? (
              <p className="font-body text-sm text-white/40 mt-3">Loading your holdings…</p>
            ) : data.holdings.length === 0 ? (
              <p className="font-body text-sm text-white/40 mt-3">
                Nothing recorded yet. Add a holding below — statement import will merge into this
                same ledger later, so nothing entered here is wasted.
              </p>
            ) : (
              <div className="overflow-x-auto mt-4">
                {/* 🔴 NO `min-w`, and secondary columns COLLAPSE on small
                    screens — the same pattern the Horizon page uses. A forced
                    600px table made the whole page scroll sideways on a phone,
                    with Value pushed off the edge, which is the one column that
                    matters most. Folios and Units move INTO the first cell on
                    mobile rather than disappearing. */}
                <table className="w-full font-body text-sm">
                  <caption className="caption-top text-left font-body text-[11px] text-white/35 pb-2">
                    {data.changeSince
                      ? `Gain and loss are PRICE movement against ${new Date(data.changeSince + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })}, the last recorded mark. Money you added or withdrew is listed separately, not counted as a gain.`
                      : 'No earlier mark yet — today is the first. Gain and loss appear from tomorrow.'}
                  </caption>
                  <thead>
                    <tr className="border-b border-white/10">
                      {[
                        { label: 'Scheme', cls: 'text-left' },
                        { label: 'Folios', cls: 'hidden lg:table-cell text-left' },
                        { label: 'Units', cls: 'hidden sm:table-cell text-right' },
                        { label: 'Value', cls: 'text-right' },
                        { label: '', cls: 'text-right' },
                      ].map((h, i) => (
                        <th
                          key={h.label || i}
                          className={`font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5 whitespace-nowrap ${h.cls}`}
                        >
                          {h.label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.holdings.map((h) => (
                      <tr key={h.key} className="border-b border-white/[0.06] last:border-0">
                        <td className="py-3">
                          <div className="flex items-baseline gap-2">
                            <span className="text-white/85">{h.schemeName}</span>
                            {/* US instruments have no ISIN and no folio, and are
                                priced from INDmoney rather than AMFI — worth
                                marking so the empty Folios cell reads as
                                "not applicable" rather than "missing". */}
                            {h.form === 'US' && (
                              <span className="px-1.5 py-px rounded bg-sky-400/10 text-sky-300/80 text-[9px] uppercase tracking-wider shrink-0">
                                US
                              </span>
                            )}
                          </div>
                          <div className="text-white/30 text-xs mt-0.5">
                            {h.form === 'US' ? h.schemeName !== h.isin ? h.isin.replace('US:', 'INDmoney id ') : '' : h.isin}
                          </div>
                          {/* Per-row proof that a statement import landed. The
                              table showed no lot information at all, so the
                              only evidence was an inverse figure in Coverage. */}
                          {h.lots.length > 0 && (
                            <div className="text-emerald-300/60 text-[11px] mt-0.5 tabular-nums">
                              {h.lots.length} transaction{h.lots.length === 1 ? '' : 's'}
                              {h.lotRange && <span className="text-white/25"> · {h.lotRange}</span>}
                            </div>
                          )}
                          {/* Mobile: the columns hidden above, restated here so
                              nothing is lost rather than merely off-screen. */}
                          <div className="sm:hidden text-white/45 text-xs mt-1 tabular-nums">
                            {h.units.value.toFixed(3)} units
                            {h.folios.length > 0 && (
                              <span className="text-white/25"> · folio {h.folios.map((f) => f.folioNo).join(', ')}</span>
                            )}
                          </div>
                          <div className="hidden sm:block lg:hidden text-white/30 text-xs mt-1 tabular-nums">
                            {h.folios.length > 0 && <>folio {h.folios.map((f) => f.folioNo).join(', ')}</>}
                          </div>
                          {h.flags.length > 0 && (
                            <div className="flex flex-wrap gap-1 mt-1.5">
                              {h.flags.map((f) => (
                                <span
                                  key={f}
                                  className="px-1.5 py-px rounded bg-amber-400/10 text-amber-300/80 text-[9px] uppercase tracking-wider"
                                >
                                  {FLAG_LABEL[f] ?? f}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="hidden lg:table-cell py-3 text-white/50 text-xs">
                          {h.folios.length === 0 ? (
                            <span className="text-white/25">{h.form === 'US' ? 'n/a' : '—'}</span>
                          ) : (
                            // Folio numbers only. The per-folio unit count sat
                            // immediately after the number with no separator,
                            // which read as one long digit string.
                            h.folios.map((f) => (
                              <div key={f.folioNo} className="tabular-nums leading-relaxed">
                                {f.folioNo}
                              </div>
                            ))
                          )}
                        </td>
                        <td className="hidden sm:table-cell py-3 text-right tabular-nums">
                          {h.units.value.toFixed(3)}
                        </td>
                        <td className="py-3 text-right tabular-nums">
                          {h.currentValueInr === null ? (
                            <span className="text-white/25">no NAV</span>
                          ) : (
                            inr(h.currentValueInr)
                          )}
                          {/* 🔴 PERFORMANCE AND CONTRIBUTIONS ARE DIFFERENT
                              THINGS. Only price movement is coloured; money you
                              put in is reported beneath in a neutral tone. A
                              single value delta showed a ₹1,100 contribution as
                              a ₹1,100 green gain — see splitValueChange(). */}
                          {typeof h.priceChangeInr === 'number' && typeof h.priceChangePct === 'number' && (
                            <div
                              className={`text-[11px] mt-0.5 tabular-nums ${
                                h.priceChangeInr > 0
                                  ? 'text-emerald-300'
                                  : h.priceChangeInr < 0
                                    ? 'text-red-300'
                                    : 'text-white/35'
                              }`}
                            >
                              {h.priceChangeInr > 0 ? '+' : h.priceChangeInr < 0 ? '−' : ''}
                              {inr(Math.abs(h.priceChangeInr))}
                              <span className="opacity-60">
                                {' '}({h.priceChangePct > 0 ? '+' : h.priceChangePct < 0 ? '−' : ''}
                                {Math.abs(h.priceChangePct).toFixed(2)}%)
                              </span>
                            </div>
                          )}
                          {typeof h.newMoneyInr === 'number' && Math.abs(h.newMoneyInr) >= 1 && (
                            <div className="text-[11px] mt-0.5 tabular-nums text-white/40">
                              {h.newMoneyInr > 0 ? '+' : '−'}
                              {inr(Math.abs(h.newMoneyInr))} {h.newMoneyInr > 0 ? 'added' : 'withdrawn'}
                            </div>
                          )}
                        </td>
                        <td className="py-3 text-right">
                          <button
                            onClick={() => removeHolding(h.key)}
                            className="text-white/30 hover:text-red-300 text-xs transition-colors"
                          >
                            Remove
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* ── Indian stocks (HDFC Sky) ────────────────────────────
              Two steps, deliberately: HDFC Sky has no OAuth scope cap, so its
              session is treated as order-capable — held in React state for one
              sync and gone when the tab closes. Nothing is persisted, which is
              why there is no "connected" state to come back to. */}
          <div className="px-6 sm:px-8 py-6 border-b border-white/10">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <Micro>Indian stocks · HDFC Sky</Micro>
              <span className="font-body text-[11px] text-white/35">
                {data ? `${data.portfolio.indiaEquityCount} holding(s) recorded` : ''}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-3 mt-4">
              <button
                onClick={hdfcConnect}
                disabled={hdfcBusy}
                className="px-4 py-2 rounded-lg border border-white/15 text-white/70 font-body text-xs hover:border-white/40 disabled:opacity-40 transition-colors"
              >
                {hdfcSession ? 'Sign in again' : 'Sign in to HDFC Sky'}
              </button>
              <button
                onClick={hdfcImport}
                disabled={hdfcBusy || !hdfcSession}
                className="px-4 py-2 rounded-lg bg-gold-400 text-navy-900 font-body text-xs font-semibold hover:bg-gold-500 disabled:opacity-40 transition-colors"
              >
                {hdfcBusy ? 'Working…' : 'Import holdings'}
              </button>
              {hdfcSession && (
                <span className="font-body text-[11px] text-emerald-300/70">session open — this tab only</span>
              )}
            </div>

            {hdfcReport && <p className="font-body text-xs text-white/60 mt-3">{hdfcReport}</p>}
          </div>

          {/* ── Fixed income ──────────────────────────────────────────────
              FD / RD / PPF / EPF / gratuity, entered by hand. A LEDGER of
              deposits and withdrawals, not one overwritten figure: a single
              number has no history, so a withdrawal and a typo look identical.
              The balance is therefore DERIVED and auditable, like the holdings
              ledger above it.

              This is the live source for the FIRE projection's fixed-income
              leg — the config's hardcoded ₹60L is only a fallback for when
              nothing has been entered. */}
          <div className="px-6 sm:px-8 py-6 border-b border-white/10">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <Micro>Fixed income · FD, RD, PPF, EPF, gratuity</Micro>
              {fi && (
                <span className="font-body text-[11px] text-white/35">
                  grows at {(fi.growthRate * 100).toFixed(0)}% a year in the FIRE projection
                </span>
              )}
            </div>

            {fi && (
              <>
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-x-8 gap-y-4 mt-4">
                  <div>
                    <div className="flex items-center gap-1.5">
                      <Micro>Balance today</Micro>
                      <span className="px-1.5 py-px rounded bg-white/10 text-white/50 font-body text-[9px] uppercase tracking-wider">
                        computed
                      </span>
                    </div>
                    <div className={`font-display text-xl font-semibold tabular-nums mt-1 ${fi.summary.overdrawn ? 'text-red-300' : 'text-white'}`}>
                      {inr(fi.summary.balance)}
                    </div>
                  </div>
                  <div>
                    <Micro>Contributed, net</Micro>
                    <div className="font-display text-xl font-semibold tabular-nums mt-1 text-emerald-300/85">
                      {inr(fi.summary.contributed)}
                    </div>
                    <div className="font-body text-[10px] text-white/30 mt-0.5">
                      {inr(fi.summary.totalDeposited)} in · {inr(fi.summary.totalWithdrawn)} out
                    </div>
                  </div>
                  <div>
                    <Micro>Interest accrued</Micro>
                    <div className="font-display text-xl font-semibold tabular-nums mt-1 text-sky-300/85">
                      {inr(fi.summary.accruedInterest)}
                    </div>
                    <div className="font-body text-[10px] text-white/30 mt-0.5">
                      at {(fi.growthRate * 100).toFixed(0)}%, to {fi.summary.accruedTo}
                    </div>
                  </div>
                  <div>
                    <Micro>In 15 years</Micro>
                    <div className="font-display text-xl font-semibold tabular-nums mt-1 text-white/70">
                      {inr(fi.summary.balance * Math.pow(1 + fi.growthRate, 15))}
                    </div>
                    <div className="font-body text-[10px] text-white/30 mt-0.5">projected</div>
                  </div>
                </div>

                {fi.summary.overdrawn && (
                  <p className="font-body text-xs text-red-300/85 mt-3">
                    Withdrawals exceed deposits, so this balance is negative. It is shown as-is
                    rather than floored at zero — flooring it would hide the mistake and quietly
                    overstate your FIRE position.
                  </p>
                )}

                {fi.summary.byInstrument.length > 0 && (
                  <div className="flex flex-wrap gap-x-5 gap-y-1.5 mt-4">
                    {fi.summary.byInstrument.map((b) => (
                      <span key={b.instrument} className="font-body text-[11px] text-white/45">
                        {b.instrument}{' '}
                        <span className="text-white/70 tabular-nums">{inr(b.balance)}</span>
                      </span>
                    ))}
                  </div>
                )}

                {fi.entries.length > 0 && (
                  <div className="overflow-x-auto mt-5">
                    <table className="w-full font-body text-sm min-w-[520px]">
                      <thead>
                        <tr className="border-b border-white/10">
                          <th className="text-left  font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5">Date</th>
                          <th className="text-left  font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5">Instrument</th>
                          <th className="text-right font-normal text-[10px] uppercase tracking-[0.14em] text-emerald-300/60 pb-2.5">Deposit</th>
                          <th className="text-right font-normal text-[10px] uppercase tracking-[0.14em] text-amber-300/60 pb-2.5">Withdraw</th>
                          <th className="text-right font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5">Balance</th>
                          <th className="pb-2.5" />
                        </tr>
                      </thead>
                      <tbody>
                        {fi.entries.map((e) => (
                          <tr key={e.id} className="border-b border-white/[0.06] last:border-0">
                            <td className="py-3 text-white/60 tabular-nums text-xs">{e.date}</td>
                            <td className="py-3">
                              <span className="text-white/85">{e.instrument}</span>
                              {e.label && <span className="text-white/35 text-xs ml-2">{e.label}</span>}
                            </td>
                            <td className="py-3 text-right tabular-nums text-emerald-300/85">
                              {e.kind === 'deposit' ? inr(e.amount) : ''}
                            </td>
                            <td className="py-3 text-right tabular-nums text-amber-300/85">
                              {e.kind === 'withdrawal' ? inr(e.amount) : ''}
                            </td>
                            <td className="py-3 text-right tabular-nums text-white/55">{inr(e.balanceAfter)}</td>
                            <td className="py-3 text-right">
                              <button
                                onClick={() => removeFiEntry(e.id)}
                                className="text-white/30 hover:text-red-300 text-xs transition-colors"
                              >
                                Remove
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}

            <div className="flex flex-wrap items-end gap-3 mt-5">
              <div>
                <Micro>Date</Micro>
                <input
                  type="date"
                  value={fiDate}
                  onChange={(e) => setFiDate(e.target.value)}
                  className="mt-1.5 w-40 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 font-body text-sm outline-none focus:border-gold-400/60 transition-colors"
                />
              </div>
              <div>
                <Micro>Instrument</Micro>
                <select
                  value={fiInstrument}
                  onChange={(e) => setFiInstrument(e.target.value)}
                  className="mt-1.5 w-32 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 font-body text-sm outline-none focus:border-gold-400/60 transition-colors"
                >
                  {FI_TYPES.map((t) => (
                    <option key={t} value={t} className="bg-navy-900">{t}</option>
                  ))}
                </select>
              </div>
              <div>
                <Micro>Note</Micro>
                <input
                  type="text"
                  value={fiLabel}
                  onChange={(e) => setFiLabel(e.target.value)}
                  placeholder="HDFC FD 5yr (optional)"
                  className="mt-1.5 w-48 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 font-body text-sm outline-none focus:border-gold-400/60 transition-colors"
                />
              </div>
              <div>
                <Micro>Amount ₹</Micro>
                <input
                  type="number"
                  value={fiAmount}
                  onChange={(e) => setFiAmount(e.target.value)}
                  placeholder="500000"
                  className="mt-1.5 w-36 rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 font-body text-sm outline-none focus:border-gold-400/60 transition-colors"
                />
              </div>
              <div>
                <Micro>Direction</Micro>
                <div className="mt-1.5 inline-flex rounded-lg border border-white/15 overflow-hidden">
                  {(['deposit', 'withdrawal'] as const).map((k) => (
                    <button
                      key={k}
                      onClick={() => setFiKind(k)}
                      className={`px-4 py-2 font-body text-sm transition-colors ${
                        fiKind === k
                          ? k === 'deposit'
                            ? 'bg-emerald-400/20 text-emerald-200'
                            : 'bg-amber-400/20 text-amber-200'
                          : 'text-white/45 hover:text-white/70'
                      }`}
                    >
                      {k === 'deposit' ? 'Deposit' : 'Withdraw'}
                    </button>
                  ))}
                </div>
              </div>
              <button
                onClick={addFiEntry}
                disabled={fiSaving}
                className="px-5 py-2 rounded-lg bg-gold-400 text-navy-900 font-body text-sm font-semibold hover:bg-gold-500 disabled:opacity-40 transition-colors"
              >
                {fiSaving ? 'Saving…' : 'Record'}
              </button>
            </div>
            <p className="font-body text-[11px] text-white/40 mt-3 max-w-2xl leading-relaxed">
              <span className="text-amber-300/80">Record deposits and withdrawals only.</span>{' '}
              Interest is added automatically at {fi ? (fi.growthRate * 100).toFixed(0) : '6'}% a
              year, compounding from each entry&apos;s own date.
            </p>
          </div>

          {/* Manual entry */}
          <div className="px-6 sm:px-8 py-6">
            <Micro>Add any new MF holding</Micro>
            <p className="font-body text-xs text-white/40 mt-1 max-w-2xl">
              Future syncs will happen automatically — a later import merges into this same row
              rather than replacing it, and a holding is never removed just because a file
              omitted it.
            </p>
            <div className="flex flex-wrap items-end gap-3 mt-4">
              {[
                { label: 'Scheme name', value: schemeName, set: setSchemeName, ph: 'SBI Small Cap Fund', w: 'w-56', type: 'text' },
                { label: 'ISIN', value: isin, set: setIsin, ph: 'INF200K01VT2', w: 'w-40', type: 'text' },
                { label: 'Folio', value: folioNo, set: setFolioNo, ph: '20820702', w: 'w-32', type: 'text' },
                { label: 'Units', value: units, set: setUnits, ph: '1708.103', w: 'w-32', type: 'number' },
                { label: 'Cost basis ₹', value: costBasis, set: setCostBasis, ph: 'optional', w: 'w-32', type: 'number' },
              ].map((f) => (
                <div key={f.label}>
                  <Micro>{f.label}</Micro>
                  <input
                    type={f.type}
                    value={f.value}
                    onChange={(e) => f.set(e.target.value)}
                    placeholder={f.ph}
                    className={`mt-1.5 ${f.w} rounded-lg border border-white/15 bg-white/[0.04] px-3 py-2 font-body text-sm outline-none focus:border-gold-400/60 transition-colors`}
                  />
                </div>
              ))}
              <button
                onClick={addHolding}
                disabled={saving}
                className="px-5 py-2 rounded-lg bg-gold-400 text-navy-900 font-body text-sm font-semibold hover:bg-gold-500 disabled:opacity-40 transition-colors"
              >
                {saving ? 'Saving…' : 'Add holding'}
              </button>
            </div>
          </div>

        </div>
      </div>
    </AppShell>
  );
}
