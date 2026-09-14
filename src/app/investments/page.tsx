'use client';
// src/app/investments/page.tsx
// Investment Horizon Advisor — decision-support for the monthly contribution.
//
// GUARDRAIL (standing, non-negotiable): this page SUGGESTS and RECORDS only.
// It has no order, trade, transfer or payment path, and every real investment
// is placed by hand in INDmoney/Groww. See CLAUDE.md rule 23.
//
// Access mirrors /finance exactly: admin role AND Personal-section access,
// gated at all three layers per rule 19.
//
// VISUAL LANGUAGE — deliberately unlike the rest of the app. Every other page
// uses white cards on light grey (shadow-card, rounded-card). This one is a
// dark institutional slab: hairline rules instead of shadows, tabular figures
// so columns of numbers align, uppercase micro-labels, and gold reserved for
// the single primary figure. The intent is a research terminal, not a
// household dashboard — the content is a financial statement and should read
// as one. Keep it visually distinct if this page is ever restyled.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HideAmountsToggle, MASK, formatInr, useHideAmounts } from '@/components/investments/AmountPrivacy';
import { useRouter } from 'next/navigation';
import { createPortal } from 'react-dom';
import AppShell from '@/components/layout/AppShell';
import { useAuth, hasInvestmentsAccess } from '@/contexts/AuthContext';
import { offlineSafeNavigate } from '@/lib/offlineSafeNavigate';
import { fetchJsonWithRetry } from '@/lib/retryFetch';
import { redistribute, rescaleBuckets } from '@/lib/investments/manualSplit';
import { monthKey, type ReconcileState } from '@/lib/investments/contributions';
import toast from 'react-hot-toast';

interface BucketAmounts {
  part1: number;
  part2: number;
  part3: number;
}

interface AllocationRow {
  symbol: string;
  /** Ledger key (`US:<code>`) — required to record a contribution, and the
   *  row's IDENTITY for React keys and pins. `symbol` is a display name and is
   *  not unique (rule 40). */
  key: string;
  name?: string;
  kind: 'etf' | 'stock';
  amountInr: number;
  amountUsd: number | null;
  pctOfMonthly: number;
  reason: string;
  buckets: BucketAmounts;
}

interface Plan {
  monthlyAmountInr: number;
  usTotalInr: number;
  etfSleeveInr: number;
  stockSleeveInr: number;
  remainderInr: number;
  bucketTotals: BucketAmounts;
  rows: AllocationRow[];
  usdInr: number | null;
  warnings: string[];
}

interface SegmentRead {
  name: string;
  pe: number;
  standing: 'cheaper' | 'in_line' | 'richer';
  vsLargeCap: number;
}

interface OutlookResponse {
  outlook: {
    gap: { deviation: number; band: string; spVsOwnAvg: number; niftyVsOwnAvg: number } | null;
    segments: SegmentRead[];
    depreciation: { low: number; base: number; high: number } | null;
    cape: number | null;
    confidence: Record<string, string>;
    summary: string;
    unavailable: string[];
  };
  fetchedAt: string;
}

interface Tilt {
  band: string;
  low: number;
  base: number;
  high: number;
  neutralTarget: number;
  reason: string;
  tension: string | null;
  deviation: number;
}

interface IndiaRow {
  schemeName: string;
  /** Registrar (AMFI) name, shown in brackets when it differs materially. */
  altName?: string | null;
  isin: string;
  folioNo: string | null;
  segmentLabel: string;
  amountInr: number;
  pctOfSleeve: number;
  reason: string;
}

interface IndiaPlan {
  sleeveInr: number;
  rows: IndiaRow[];
  excluded: { schemeName: string; isin: string | null; segment: string; segmentLabel: string; why: string }[];
  gaps: { segmentLabel: string; orphanedWeight: number; note: string }[];
  warnings: string[];
}

interface AllocationResponse {
  usError?: string | null;
  targets: { total: number; etf: number; stock: number };
  neutralTargets?: { total: number; etf: number; stock: number };
  tilt?: Tilt | null;
  currentUsValueInr?: number;
  indiaPlan?: IndiaPlan | null;
  indiaError?: string | null;
  plan?: Plan;
  /** Saved for this month, and the part the ledger has not caught up with —
   *  the split already counts the latter so a fund is not topped up twice. */
  committed?: {
    totalInr: number;
    notYetInLedgerInr: number;
    /** Already invested + what is being allocated now. Target percentages apply
     *  to THIS, not to the instalment (rule 73). */
    monthTotalInr: number;
    bySleeve: { sleeve: string; alreadyInr: number; targetInr: number; amountInr: number; saturated: boolean }[];
  };
  error?: string;
  /** Server timestamp for this read — real, never guessed client-side. */
  asOf?: string;
}

const CALLBACK_MESSAGES: Record<string, { ok: boolean; text: string }> = {
  connected:       { ok: true,  text: 'INDmoney connected — read-only portfolio access.' },
  denied:          { ok: false, text: 'Connection cancelled at INDmoney.' },
  expired:         { ok: false, text: 'The connection attempt timed out. Please try again.' },
  invalid:         { ok: false, text: 'INDmoney returned an unexpected response.' },
  state_mismatch:  { ok: false, text: 'Security check failed — connection refused.' },
  exchange_failed: { ok: false, text: 'Could not complete the connection with INDmoney.' },
};

/**
 * Breadcrumb trail to this page. Labels and paths mirror AppShell's NAV
 * entries ('Home' -> /controller, 'Finance' -> /finance) so the two agree.
 * /investments is reached only via Finance, per CLAUDE.md rule 24.
 */
const TRAIL = [
  { label: 'Home',    path: '/controller' },
  { label: 'Finance', path: '/finance' },
] as const;

/** Starting figure for the amount box. Editable — never treated as actual. */
const INITIAL_MONTHLY = 70000;

/**
 * Auto-refresh cadence while this page is open. 5 minutes is frequent enough
 * that a holding bought minutes ago shows up without a manual click, without
 * hammering INDmoney's servers on every tick. Polling also has a useful
 * side-effect: it keeps the stored access token refreshed (see
 * getValidAccessToken's expiry-skew logic) for as long as the tab stays open.
 */
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;


/** Formats the server's `asOf` ISO stamp — never a client-guessed time. */
function asOfTime(iso: string | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** Uppercase hairline label used throughout this page. */
function Micro({ children }: { children: React.ReactNode }) {
  return <div className="font-body text-[10px] uppercase tracking-[0.18em] text-white/40">{children}</div>;
}

/**
 * One shimmer bar.
 *
 * `motion-safe:` is deliberate — a pulsing block is exactly the kind of
 * animation that triggers discomfort for people who set prefers-reduced-motion,
 * and the skeleton still reads perfectly as a static grey block.
 */
function Bar({ w, h = 'h-3', className = '' }: { w: string; h?: string; className?: string }) {
  return <div className={`${w} ${h} rounded bg-white/[0.07] motion-safe:animate-pulse ${className}`} />;
}

/**
 * Placeholder for a section still loading.
 *
 * These exist because the allocation fetch takes 4–8 seconds (it fans out to
 * AMFI, NSE, multpl and INDmoney) and the page had nothing at all in that gap —
 * so it read as broken or empty rather than busy. The skeleton mirrors the
 * shape of what is coming, and the section LABEL is shown for real, so the
 * wait is legible rather than blank.
 *
 * `role="status"` + `aria-label` announce the wait to a screen reader; the bars
 * themselves are decorative and hidden from the accessibility tree.
 */
function SectionSkeleton({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div
      className="px-6 sm:px-8 py-6 border-b border-white/10"
      role="status"
      // Not lower-cased: doing so read out as "loading india sleeve" and
      // "loading this month's us share", flattening the proper nouns.
      aria-label={`Loading ${label}`}
    >
      <Micro>{label}</Micro>
      <div aria-hidden="true" className="mt-4">
        {children}
      </div>
    </div>
  );
}

export default function InvestmentsPage() {
  const { user, loading } = useAuth();
  const router = useRouter();

  // 🔴 Hide-amounts toggle (shared across Horizon, Goals and Holdings). Every
  // rupee figure on this page formats through `inr`, so shadowing it here masks
  // them all while percentages stay visible. Declared with the other hooks,
  // ABOVE any early return — a hook placed after one broke this page before.
  const [amountsHidden, toggleAmounts] = useHideAmounts();
  const inr = (n: number) => (amountsHidden ? MASK : formatInr(n));

  const [monthly, setMonthly] = useState(String(INITIAL_MONTHLY));
  const [data, setData]       = useState<AllocationResponse | null>(null);
  const [outlook, setOutlook] = useState<OutlookResponse | null>(null);
  const [exitReview, setExitReview] = useState<{
    counts: { total: number; considerExit: number; waitForGate: number; hold: number; locked: number; cannotEvaluate: number };
    actionable: { key: string; schemeName: string; verdict: string; headline: string; detail: string }[];
    all: { key: string; schemeName: string; verdict: string; headline: string }[];
  } | null>(null);
  const [busy, setBusy]       = useState(false);

  // Manual per-fund overrides for the India sleeve, keyed by ISIN.
  //
  // Deliberately NOT persisted. An override is a statement about THIS month's
  // placement (an existing SIP already covers part of a fund, say), not a
  // standing preference -- carrying it forward would silently anchor next
  // month's plan to a stale decision while still presenting it as the engine's
  // suggestion. Reloading or changing the amount returns to the computed split.
  const [pins, setPins] = useState<Record<string, number>>({});

  // Funds the user has pulled INTO this month's split from the "held, but not
  // topped up" list -- typically because they run an active SIP there. Same
  // lifetime as `pins`: this month's placement, never a stored preference.
  const [added, setAdded] = useState<string[]>([]);

  // The same override mechanism for the US tables, keyed by symbol. ETFs and
  // stocks are SEPARATE sleeves with separate totals, so each redistributes
  // within its own -- editing an ETF must never quietly take money from the
  // stock sleeve, which is sized by a different target.
  const [usPins, setUsPins] = useState<Record<string, number>>({});

  // The contribution ledger: how overdue reconciliation is, and whether this
  // month is already saved. Both come from the server -- never assumed.
  const [reconcile, setReconcile] = useState<ReconcileState | null>(null);
  const [reconcileError, setReconcileError] = useState<string | null>(null);
  const [savedMonths, setSavedMonths] = useState<string[] | null>(null);
  /**
   * What is already SAVED for this month, per holding key. Read back from the
   * contribution ledger so each fund can show what has been committed to it —
   * without it the page could tell you the month was saved but not where the
   * money went, which is the question the user actually had.
   */
  const [savedRows, setSavedRows] = useState<Record<string, number>>({});
  /**
   * Raw text for the amount inputs, while they are being typed.
   *
   * 🔴 A NUMERIC `value` CANNOT BE EMPTY. Binding the input straight to the
   * computed amount meant clearing the field wrote 0 to the pin, and 0 rendered
   * straight back as "0" — so the user had to select-and-replace a zero on
   * every row instead of just typing. The draft holds the literal keystrokes;
   * the pin holds the number.
   */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [refreshingSignal, setRefreshingSignal] = useState(false);

  // Detail sections collapsed by default. Both are reference rather than
  // action: "held, but not topped up" explains ZEROS, and the exit review is
  // deliberately quiet (nothing is recommended without a measured edge). Their
  // headline counts stay visible while collapsed, so nothing is hidden — only
  // the per-row detail is folded away.
  const [showNotToppedUp, setShowNotToppedUp] = useState(false);
  const [showExitReview, setShowExitReview] = useState(false);

  // Set when the server refuses a re-save (409). Holding the SERVER's own
  // description of the stored month means the dialog states what is really on
  // record, not what the client last happened to see.
  const [confirmSave, setConfirmSave] = useState<{
    month: string;
    rowCount: number;
    totalInr: number;
    message: string;
  } | null>(null);

  // Read by the interval/visibility effects below so they always use the
  // CURRENT typed amount without needing to re-run (and re-register their
  // timers) on every keystroke.
  const monthlyRef = useRef(monthly);
  const lastFetchAtRef = useRef(0);

  /**
   * True while there is unsaved work on this page.
   *
   * 🔴 THE AUTO-REFRESH WAS DESTROYING EDITS IN PROGRESS. `load()` deliberately
   * clears every override (`setPins({})` / `setUsPins({})`) because overrides
   * are proportioned against the engine's suggested figures, and a refreshed
   * plan invalidates them — that part is correct. But the 5-minute timer called
   * `load()` regardless of what the user was doing, so amounts typed but not
   * yet saved simply vanished mid-entry.
   *
   * A ref, not state, so the interval's closure sees the CURRENT value without
   * the effect having to list it as a dependency — which would tear down and
   * recreate the timer on every keystroke, the same trap the `user?.email`
   * dependency below already documents.
   */
  const hasUnsavedEditsRef = useRef(false);

  // Keep the ref in sync. This must live in its own effect, not a render-time
  // assignment — React's rules-of-hooks lint (correctly) flags writing a ref
  // during render as a side effect, even though it doesn't affect this
  // render's output.
  useEffect(() => {
    monthlyRef.current = monthly;
  }, [monthly]);

  const hasUnsavedEdits =
    Object.keys(pins).length > 0 || Object.keys(usPins).length > 0 || added.length > 0;

  useEffect(() => {
    hasUnsavedEditsRef.current = hasUnsavedEdits;
  }, [hasUnsavedEdits]);

  // Same three-condition guard as /finance.
  useEffect(() => {
    if (!loading && !user) {
      toast.error('Please log in to continue.');
      offlineSafeNavigate(router, '/', { replace: true });
      return;
    }
    if (!loading && user && user.role !== 'admin') {
      toast.error('You do not have permission to view the Investment Horizon page.');
      offlineSafeNavigate(router, '/controller?reason=unauthorized', { replace: true });
      return;
    }
    if (!loading && user && !hasInvestmentsAccess(user)) {
      toast.error('Investment Horizon access is required. Ask the Admin to grant it in Access Control.');
      offlineSafeNavigate(router, '/controller?reason=restricted', { replace: true });
    }
  }, [user, loading, router]);

  // Surface the OAuth round-trip result once, then clean the URL. Read from
  // location rather than useSearchParams(): the latter forces the whole page
  // into a Suspense boundary for static export, and this effect is client-only
  // regardless.
  useEffect(() => {
    const flag = new URLSearchParams(window.location.search).get('ind');
    if (!flag) return;
    const msg = CALLBACK_MESSAGES[flag];
    if (msg) (msg.ok ? toast.success : toast.error)(msg.text);
    window.history.replaceState({}, '', '/investments');
  }, []);

  const load = useCallback(async (amount: number) => {
    setBusy(true);
    try {
      // `indiaError` is the transient one — it fired once here while three
      // immediate retries all succeeded. `usError` is NOT retried: "not
      // connected" is a real answer and retrying it just delays the page.
      const { body } = await fetchJsonWithRetry<AllocationResponse>(
        `/api/investments/us-allocation?monthly=${amount}`,
        { isSoftFailure: (b) => !!(b as AllocationResponse | null)?.indiaError },
      );
      if (body) {
        setData(body);
        // Overrides are proportioned against the engine's suggested figures,
        // so a fresh plan invalidates them -- keeping them would silently
        // rebalance against numbers the user never saw.
        setPins({});
        setAdded([]);
        setUsPins({});
        // A stale draft would re-anchor an input to a figure the engine no
        // longer suggests, while still looking like the engine's own number.
        setDrafts({});
      } else toast.error('Could not load the allocation.');
    } catch {
      toast.error('Could not load the allocation.');
    } finally {
      setBusy(false);
      lastFetchAtRef.current = Date.now();
    }
  }, []);

  // Exit review. No `edge` param is sent on purpose: without a measured
  // switching advantage the evaluator recommends nothing, and only lock-in
  // state and long-term-gate timing surface. Supplying a guessed edge turned
  // 9 of 21 holdings into "consider exit" — see the route's note.
  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    (async () => {
      try {
        const { ok, body } = await fetchJsonWithRetry<typeof exitReview>('/api/investments/exit');
        if (!cancelled && ok && body) setExitReview(body);
      } catch {
        // Silent — the section renders nothing rather than a scary error.
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- user?.email is intentional
  }, [loading, user?.email]);

  // Contribution ledger + reconciliation clock.
  const loadContributions = useCallback(async (): Promise<{ apply: () => void } | null> => {
    try {
      const { body } = await fetchJsonWithRetry<{
        records: { month: string; rows?: { key: string; amountInr: number }[] }[] | null;
        reconcile: ReconcileState | null;
        error?: string;
      }>('/api/investments/contributions', { isSoftFailure: (b) => !!(b as { error?: string } | null)?.error });

      // 🔴 "None saved" and "could not read" are different answers and must not
      // collapse into one (rule 36). An error leaves `savedMonths` null, so the
      // Save button never claims this month is unsaved on the strength of a
      // failed read.
      if (body?.error || !body?.records) {
        const msg = body?.error ?? 'Could not read your saved contributions.';
        return { apply: () => { setReconcileError(msg); setSavedMonths(null); setReconcile(null); } };
      }
      const months = body.records.map((r) => r.month);
      const rec = body.reconcile;
      const thisMonth = body.records.find((r) => r.month === monthKey(new Date()));
      const saved: Record<string, number> = {};
      for (const row of thisMonth?.rows ?? []) saved[row.key] = row.amountInr;
      return {
        apply: () => {
          setReconcileError(null);
          setSavedMonths(months);
          setReconcile(rec);
          setSavedRows(saved);
        },
      };
    } catch {
      return { apply: () => { setReconcileError('Could not read your saved contributions.'); setSavedMonths(null); } };
    }
  }, []);

  // Matches the other fetch effects in this file: an async IIFE with a cancel
  // flag, so a state update cannot land after unmount (and the effect body does
  // no synchronous setState).
  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    (async () => {
      const result = await loadContributions();
      if (!cancelled && result) result.apply();
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- user?.email is intentional
  }, [loading, user?.email]);

  /**
   * Re-fetches the valuation signal on demand.
   *
   * The S&P P/E and Nifty P/E come from a scrape and an NSE endpoint that both
   * fail intermittently, and when either is missing the whole gap cannot be
   * computed — which is what produces "the valuation signal is unavailable".
   * That is usually transient, so it is worth another try.
   *
   * 🔴 THE CACHE-BUSTER IS LOAD-BEARING. The route sets `revalidate = 900`, so
   * a plain re-request can be served the SAME cached failure for fifteen
   * minutes — a refresh button that cannot actually refresh is worse than none,
   * because it makes a stale failure look confirmed.
   */
  const refreshOutlook = async () => {
    setRefreshingSignal(true);
    try {
      const res = await fetch(`/api/investments/outlook?refresh=${Date.now()}`, { cache: 'no-store' });
      const body = (await res.json()) as OutlookResponse;
      if (res.ok && body?.outlook) {
        setOutlook(body);
        // Report the OUTCOME, not the act. "Refreshed" while the signal is
        // still missing would be a false success.
        if (body.outlook.gap) toast.success('Valuation signal refreshed.');
        else toast.error('Still could not reach the market data sources.');
      } else {
        toast.error('Could not reach the market data sources.');
      }
    } catch {
      toast.error('Could not reach the market data sources.');
    } finally {
      setRefreshingSignal(false);
    }
  };

  // Market outlook — independent of the holdings fetch, so a broker problem
  // never hides the valuation signal (and vice versa). Depends on user?.email
  // (stable), not user, per PROJECT_MEMORY §19.
  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    (async () => {
      try {
        const { ok, body } = await fetchJsonWithRetry<OutlookResponse>('/api/investments/outlook');
        if (!cancelled && ok && body) setOutlook(body);
      } catch {
        // Silent: the outlook panel renders its own unavailable state.
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- user?.email is intentional
  }, [loading, user?.email]);

  // Initial fetch. Deliberately does NOT go through load(): that sets the busy
  // flag synchronously, and a synchronous setState inside an effect triggers
  // cascading renders. Here setData only ever runs after an await, and a
  // cancellation flag stops a late response landing on an unmounted page.
  // Deliberately depends on `user?.email` (a stable primitive), NOT the
  // `user` object itself. AuthContext's whoami poll calls setUser with a
  // brand-new object on every 60s check — including when nothing actually
  // changed — so a dependency on `user` re-fires this effect on every poll,
  // stacking a fresh fetch every ~minute the tab is open. Caught via network
  // inspection: multiple concurrent requests to this route piling up.
  useEffect(() => {
    if (loading || !user) return;
    let cancelled = false;
    (async () => {
      try {
        const { body } = await fetchJsonWithRetry<AllocationResponse>(
          `/api/investments/us-allocation?monthly=${INITIAL_MONTHLY}`,
          { isSoftFailure: (b) => !!(b as AllocationResponse | null)?.indiaError },
        );
        if (!cancelled && body) setData(body);
      } catch {
        if (!cancelled) toast.error('Could not load the allocation.');
      } finally {
        if (!cancelled) lastFetchAtRef.current = Date.now();
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- user?.email is intentional, see comment above
  }, [loading, user?.email]);

  // Live refresh: a timer tick every REFRESH_INTERVAL_MS, plus an immediate
  // refresh when the tab regains focus after being away longer than that
  // interval (covers "left it open overnight, came back" without polling a
  // hidden tab). Both call load() from inside an async callback fired later
  // by the browser — not synchronously during the effect body — so this does
  // not trip the set-state-in-effect rule that shaped the mount fetch above.
  // Same fix as the mount-fetch effect: depend on user?.email, not user.
  // Depending on the object would tear down and recreate this timer on
  // every 60s whoami poll — since that happens more often than the 5-minute
  // refresh interval, the timer would be reset before it could ever fire,
  // silently defeating the entire live-refresh feature.
  useEffect(() => {
    if (loading || !user) return;

    const tick = () => {
      if (document.hidden) return;
      // 🔴 NEVER REFRESH OVER UNSAVED WORK. A refresh resets every override, so
      // firing one while the user is part-way through entering amounts throws
      // their work away with no warning and no undo. Deferring costs at most a
      // slightly stale plan; clobbering costs the user their input.
      if (hasUnsavedEditsRef.current) return;
      load(Number(monthlyRef.current) || 0);
    };
    const intervalId = setInterval(tick, REFRESH_INTERVAL_MS);

    const onVisibilityChange = () => {
      if (document.hidden) return;
      // `tick` applies the unsaved-edits guard itself, so coming back to the
      // tab cannot wipe edits either.
      if (Date.now() - lastFetchAtRef.current >= REFRESH_INTERVAL_MS) tick();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- user?.email is intentional, see comment above
  }, [loading, user?.email, load]);


  const plan = data?.plan;
  const rawEtfRows   = useMemo(() => plan?.rows.filter((r) => r.kind === 'etf')   ?? [], [plan]);
  const rawStockRows = useMemo(() => plan?.rows.filter((r) => r.kind === 'stock') ?? [], [plan]);

  /**
   * Applies the user's overrides within ONE sleeve, rescaling each row's USD
   * figure and horizon buckets to whatever its rupee amount became.
   *
   * The USD column is recomputed from the live rate rather than scaled, so it
   * stays a true conversion of the displayed rupees. When no rate was available
   * the engine already reports null, and an override must not turn that absence
   * into a guess.
   */
  /**
   * What an amount input should DISPLAY.
   *
   * A live draft wins (so a cleared field stays cleared while typing), then a
   * zero renders BLANK rather than "0" — a row the engine allocated nothing to
   * should invite a number, not make the user delete one first.
   */
  const inputValue = (key: string, amount: number): string =>
    drafts[key] ?? (amount === 0 ? '' : String(amount));

  /** One handler for both sleeves: record the keystrokes AND the number. */
  const onAmountChange = (
    key: string,
    raw: string,
    setter: React.Dispatch<React.SetStateAction<Record<string, number>>>,
  ) => {
    setDrafts((prev) => ({ ...prev, [key]: raw }));
    setter((prev) => ({ ...prev, [key]: raw === '' ? 0 : Math.max(0, Number(raw)) }));
  };

  /** Drop the draft on blur so the canonical, re-split figure shows again. */
  const onAmountBlur = (key: string) =>
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });

  const applyUsPins = (rows: AllocationRow[], sleeveInr: number): (AllocationRow & { pinned: boolean })[] => {
    if (rows.length === 0) return [];
    const split = redistribute({
      // Identity is the LEDGER KEY, never the display name — two US rows can
      // share a name (rule 40), and pinning by name edited both at once.
      rows: rows.map((r) => ({ key: r.key, suggestedInr: r.amountInr })),
      totalInr: sleeveInr,
      pinned: usPins,
    });
    const byKey = new Map(split.rows.map((r) => [r.key, r]));
    return rows.map((r) => {
      const cell = byKey.get(r.key);
      const amountInr = cell?.amountInr ?? r.amountInr;
      return {
        ...r,
        amountInr,
        amountUsd: plan?.usdInr ? amountInr / plan.usdInr : null,
        buckets: rescaleBuckets(r.buckets as unknown as Record<string, number>, r.amountInr, amountInr) as unknown as BucketAmounts,
        pinned: cell?.pinned ?? false,
      };
    });
  };

  const indiaPlanData = data?.indiaPlan ?? null;

  // Memoised together: a fresh array here would change the identity of every
  // dependent memo on every render, which is exactly what the linter flagged —
  // a `useMemo` fed by an unmemoised array recomputes unconditionally and buys
  // nothing.
  const indiaPlanRows = useMemo(() => {
    const addedRows = (indiaPlanData?.excluded ?? [])
      .filter((e) => e.isin && added.includes(e.isin))
      .map((e) => ({
        schemeName: e.schemeName,
        altName: null as string | null,
        isin: e.isin as string,
        folioNo: null as string | null,
        segmentLabel: e.segmentLabel,
        amountInr: 0,
        pctOfSleeve: 0,
        reason: 'Added by you.',
      }));
    return [...(indiaPlanData?.rows ?? []), ...addedRows];
  }, [indiaPlanData, added]);

  const indiaSplit = useMemo(
    () =>
      indiaPlanData
        ? redistribute({
            rows: indiaPlanRows.map((r) => ({ key: r.isin, suggestedInr: r.amountInr })),
            totalInr: indiaPlanData.sleeveInr,
            pinned: pins,
          })
        : null,
    [indiaPlanData, indiaPlanRows, pins],
  );

  const indiaByKey = useMemo(
    () => new Map((indiaSplit?.rows ?? []).map((r) => [r.key, r])),
    [indiaSplit],
  );

  // Memoised: these re-ran on EVERY render, including ones caused by unrelated
  // state (a toast, the reconcile panel, a toggle). The arithmetic is cheap, but
  // they also allocate fresh row objects each time, which defeats any downstream
  // reference comparison.
  const etfRows   = useMemo(() => applyUsPins(rawEtfRows,   plan?.etfSleeveInr   ?? 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- applyUsPins is a stable local closure over usPins/plan
    [rawEtfRows, plan?.etfSleeveInr, plan?.usdInr, usPins]);
  const stockRows = useMemo(() => applyUsPins(rawStockRows, plan?.stockSleeveInr ?? 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as above
    [rawStockRows, plan?.stockSleeveInr, plan?.usdInr, usPins]);

  /**
   * Saves the plan EXACTLY as displayed, including every manual override.
   *
   * 🔴 This does NOT add anything to holdings. It records what you decided to
   * invest this month; units and NAVs still come only from a registrar
   * statement (rule 39). Reconciliation is what later checks one against the
   * other -- see contributions.ts.
   */
  // 🔴 THE EARLY RETURN MOVED DOWN, DELIBERATELY. It used to sit above these
  // derived values, which is why they could not be memoised: a `useMemo` after
  // a conditional return is a conditional hook, and React throws. Everything
  // above is null-safe (`data?.` / `?? []`), so running it during the loading
  // render costs nothing and keeps every hook unconditional.
  if (loading || !user) {
    return (
      <AppShell>
        <div className="flex items-center justify-center h-64">
          <div className="text-navy-500 font-body animate-pulse">Loading…</div>
        </div>
      </AppShell>
    );
  }

  /**
   * What Save will actually write: only rows the user typed a value into.
   *
   * Derived here as well as inside `saveMonth` so the BUTTON can state it. A
   * page full of suggested amounts beside a button labelled "Save this month"
   * strongly implies all of them are about to be recorded; naming the count and
   * the total is what makes the difference visible before it is pressed.
   */
  const pendingSave = (() => {
    const india = indiaPlanRows
      .map((r) => indiaByKey.get(r.isin))
      .filter((c) => c?.pinned && c.amountInr > 0);
    const us = [...etfRows, ...stockRows].filter((r) => r.pinned && r.amountInr > 0);
    const count = india.length + us.length;
    const totalInr =
      india.reduce((s2, c) => s2 + (c?.amountInr ?? 0), 0) + us.reduce((s2, r) => s2 + r.amountInr, 0);
    return { count, totalInr };
  })();

  const saveMonth = async (allowExisting = false) => {
    const rows = [
      ...indiaPlanRows.map((r) => {
        const cell = indiaByKey.get(r.isin);
        return {
          key: r.isin,
          schemeName: r.schemeName,
          sleeve: 'india' as const,
          amountInr: cell?.amountInr ?? 0,
          source: (cell?.pinned ? 'user_set' : 'suggested') as 'user_set' | 'suggested',
        };
      }),
      ...etfRows.map((r) => ({
        key: r.key,
        schemeName: r.symbol,
        sleeve: 'us_etf' as const,
        amountInr: r.amountInr,
        source: (r.pinned ? 'user_set' : 'suggested') as 'user_set' | 'suggested',
      })),
      ...stockRows.map((r) => ({
        key: r.key,
        schemeName: r.symbol,
        sleeve: 'us_stock' as const,
        amountInr: r.amountInr,
        source: (r.pinned ? 'user_set' : 'suggested') as 'user_set' | 'suggested',
      })),
      // 🔴 ONLY WHAT THE USER ACTUALLY SET IS SAVED (user, 2026-09-05).
      //
      // Everything else on this page is a SUGGESTION the engine recomputes on
      // every load; recording it would turn a proposal the user never agreed to
      // into a contribution they are shown as having made — and it would then
      // feed the month's actual-vs-required deviation and the FIRE horizon.
      // A row is kept only when its source is `user_set`, which is exactly the
      // rows carrying an amount typed into this page.
      //
      // A zero row carries no instruction either, so both filters apply.
    ].filter((r) => r.source === 'user_set' && r.amountInr > 0);

    if (rows.length === 0) {
      // Says what to DO, not just what is missing — with nothing pinned the
      // page looks full of amounts, so "nothing to save" alone reads as a bug.
      toast.error('Nothing to save — type an amount against the funds you actually invested in.');
      return;
    }

    // The month's actual investment is the sum of what was SAVED, never the
    // pool at the top of the page. Posting the pool would record money against
    // funds that were never written, and the deviation that drives the FIRE
    // horizon would count contributions the ledger has no rows for.
    const savedTotalInr = rows.reduce((sum, r) => sum + r.amountInr, 0);

    setSaving(true);
    try {
      const res = await fetch('/api/investments/contributions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          month: monthKey(new Date()),
          monthlyAmountInr: savedTotalInr,
          rows,
          allowExisting,
        }),
      });
      const body = await res.json();

      // 409 is not a failure — it is the server asking for confirmation.
      if (res.status === 409 && body?.error === 'already_saved') {
        setConfirmSave({
          month: body.month,
          rowCount: body.rowCount,
          totalInr: body.totalInr,
          message: body.message,
        });
        return;
      }

      if (!res.ok) {
        // Quote the server, never a generic message (rule 41).
        toast.error(body?.error || 'Could not save this month.');
        return;
      }

      setConfirmSave(null);
      // Never silent: the plan saved but the horizon did not update.
      if (body.monthlyRecorded === false && body.monthlyError) toast.error(body.monthlyError);
      // 🔴 Report what actually happened. On a merge, "saved 10 rows" would
      // overstate it — only the changed funds were written.
      toast.success(
        body.replacedExisting
          ? body.changedCount + body.addedCount === 0
            ? `No changes to save for ${body.saved.month} — nothing was written.`
            : `${body.saved.month}: ${body.changedCount} updated${body.addedCount ? `, ${body.addedCount} added` : ''}, ${body.unchangedCount} unchanged · ${inr(body.totalInr)}`
          : `Saved ${body.saved.rows.length} funds for ${body.saved.month} · ${inr(body.totalInr)}`,
      );
      setSavedMonths((prev) => (prev && prev.includes(body.saved.month) ? prev : [...(prev ?? []), body.saved.month]));
      setReconcile(body.reconcile);
      setReconcileError(null);
      // 🔴 Reflect the SERVER's merged record, not what was submitted. A save is
      // a merge (a fund absent from this submission is KEPT), so echoing the
      // posted rows would drop funds that are still committed for the month.
      if (Array.isArray(body.saved?.rows)) {
        const saved: Record<string, number> = {};
        for (const r of body.saved.rows as { key: string; amountInr: number }[]) saved[r.key] = r.amountInr;
        setSavedRows(saved);
      }
    } catch {
      toast.error('Could not save this month.');
    } finally {
      setSaving(false);
    }
  };


  // The US sleeve's horizon totals are no longer displayed, so no aggregate is
  // computed here -- it would be dead code. The DATA is not lost: the server
  // still returns `plan.bucketTotals` and a `buckets` object per row, and
  // `applyUsPins` above keeps each row's buckets rescaled to its overridden
  // amount. Any future consumer has correct, override-aware figures to read;
  // the aggregate is one reduce away.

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
                    <li className="text-white/70" aria-current="page">Investment Horizon</li>
                  </ol>
                </nav>
                <div className="flex items-center gap-3 mt-2">
                  <h1 className="font-display text-[28px] sm:text-[34px] font-semibold leading-tight">
                    Monthly contribution plan
                  </h1>
                  <HideAmountsToggle hidden={amountsHidden} onToggle={toggleAmounts} />
                </div>
              </div>
              <div className="flex items-center gap-2 self-start sm:self-auto">
                {/* Sub-page, same relationship as this page has to Finance:
                    reached only from here, gated by the same startsWith
                    match in proxy.ts (/investments/goals still matches the
                    existing /investments entries — no proxy change needed). */}
                <button
                  onClick={() => offlineSafeNavigate(router, '/investments/holdings')}
                  className="px-4 py-2 rounded-full border border-white/15 text-white/70 font-body text-xs hover:border-white/40 hover:text-white transition-colors"
                >
                  📒 Holdings
                </button>
                <button
                  onClick={() => offlineSafeNavigate(router, `/investments/goals?monthly=${Number(monthly) || 0}`)}
                  className="px-4 py-2 rounded-full bg-gold-400 text-navy-900 font-body text-xs font-semibold hover:bg-gold-500 transition-colors"
                >
                  🎯 Goals
                </button>
                <button
                  onClick={() => offlineSafeNavigate(router, '/finance')}
                  className="px-4 py-2 rounded-full border border-white/15 text-white/70 font-body text-xs hover:border-white/40 hover:text-white transition-colors"
                >
                  ← Finance
                </button>
              </div>
            </div>
          </div>

          {/* Reconciliation nudge. ONE level, deliberately.
              The escalating red "Reconciliation required" was removed: an
              unreconciled month cannot corrupt any displayed figure (the
              portfolio reads `investment_holdings`, which INDmoney refreshes on
              every sync), and with no UI to reconcile a past month that banner
              could never be cleared. A permanent un-clearable warning teaches
              the reader to ignore this whole area. See contributions.ts. */}
          {reconcile && reconcile.level === 'due' && (
            <div className="px-6 sm:px-8 py-4 border-b border-white/10 bg-gold-400/[0.06]">
              <div className="flex items-start gap-3">
                <span className="mt-1.5 inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-gold-400" />
                <div className="min-w-0">
                  <div className="font-body text-[10px] uppercase tracking-[0.18em] text-gold-400/80">
                    Reconciliation due
                  </div>
                  <p className="font-body text-sm text-white/70 mt-1.5 leading-relaxed max-w-2xl">
                    {reconcile.message}
                  </p>
                  <button
                    onClick={() => offlineSafeNavigate(router, '/investments/holdings')}
                    className="mt-2 font-body text-xs text-gold-400/80 hover:text-gold-400 transition-colors"
                  >
                    reconcile in Holdings →
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* A failed READ of the ledger is not "nothing saved" (rule 36). */}
          {reconcileError && (
            <div className="px-6 sm:px-8 py-3 border-b border-white/10">
              <span className="font-body text-xs text-amber-300/80">{reconcileError}</span>
            </div>
          )}

          {/* Amount */}
          <div className="px-6 sm:px-8 py-6 border-b border-white/10">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Micro>Amount to invest this month</Micro>
              {data && !data.error && (
                /* 🔴 A PAUSED REFRESH MUST BE VISIBLE. Silently suspending it
                   would leave the reader believing figures were live when they
                   had deliberately stopped updating — the same class of problem
                   as reporting a verdict before the data is in. */
                hasUnsavedEdits ? (
                  <div className="flex items-center gap-1.5 font-body text-[11px] text-amber-300/80">
                    <span className="inline-flex h-1.5 w-1.5 rounded-full bg-amber-400" />
                    Paused while you edit
                    <span className="text-amber-300/50">· your amounts are safe until you save</span>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 font-body text-[11px] text-white/40">
                    <span className="relative flex h-1.5 w-1.5">
                      <span className="absolute inline-flex h-full w-full rounded-full bg-emerald-400 animate-pulse-glow" />
                      <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-400" />
                    </span>
                    Live
                    {asOfTime(data.asOf) && <span className="text-white/25">· updated {asOfTime(data.asOf)}</span>}
                    <span className="text-white/25">· refreshes every 5 min</span>
                  </div>
                )
              )}
            </div>
            {/* 🔴 SAY THAT THE SPLIT ALREADY KNOWS. Without this the weights look
                the same as any other month while quietly steering money away
                from funds already topped up — a correct computation with an
                absent explanation is indistinguishable from a bug (rule 51). */}
            {data?.committed && data.committed.totalInr > 0 && (
              <p className="font-body text-[11px] text-emerald-300/70 mt-2 max-w-2xl">
                {inr(data.committed.totalInr)} already saved this month, so the month totals{' '}
                <span className="text-emerald-300">{inr(data.committed.monthTotalInr)}</span>. The
                sleeve percentages below apply to that total, not to this instalment — so the new
                money is steered to whichever sleeve is furthest behind where the month should end.
                {data.committed.notYetInLedgerInr > 0 && (
                  <>
                    {' '}Within each sleeve, {inr(data.committed.notYetInLedgerInr)} has not appeared
                    in a sync yet and is counted so those funds are not topped up twice.
                  </>
                )}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-3 mt-3">
              <div className="flex items-center rounded-lg border border-white/15 bg-white/[0.04] focus-within:border-gold-400/60 transition-colors">
                <span className="pl-3.5 text-white/40 font-body text-sm">₹</span>
                <input
                  type="number"
                  min={0}
                  value={amountsHidden ? '' : monthly}
                  placeholder={amountsHidden ? MASK : undefined}
                  readOnly={amountsHidden}
                  title={amountsHidden ? 'Show amounts to change this' : undefined}
                  onChange={(e) => setMonthly(e.target.value)}
                  className="w-40 bg-transparent px-2.5 py-2.5 font-display text-lg tabular-nums outline-none"
                />
              </div>
              <button
                onClick={() => load(Number(monthly) || 0)}
                disabled={busy}
                className="px-5 py-2.5 rounded-lg bg-gold-400 text-navy-900 font-body text-sm font-semibold hover:bg-gold-500 disabled:opacity-40 transition-colors"
              >
                {busy ? 'Calculating…' : 'Recalculate'}
              </button>
              <span className="font-body text-xs text-white/35">
                Entered manually — never assumed or carried forward.
              </span>
            </div>
          </div>

          {/* 🔴 NO BROKER STATUS ON THIS PAGE. This showed INDmoney's
              connection state and, when a live MCP call was slow, announced
              "Could not reach INDmoney" -- on a screen that shows no holdings
              at all. INDmoney is a HOLDINGS source and this page is fresh money
              only (rule 33), so the dependency was at the wrong layer: a
              contribution plan failed for a reason unrelated to contributions.
              US weights now come from the ledger, so the only thing worth
              saying here is whether the ledger had US rows to split across. */}
          {data && data.usError && (
            <div className="px-6 sm:px-8 py-4 border-b border-white/10">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="inline-block h-1.5 w-1.5 rounded-full bg-amber-400" />
                <span className="font-body text-sm text-white/60">{data.usError}</span>
                <button
                  onClick={() => offlineSafeNavigate(router, '/investments/holdings')}
                  className="font-body text-xs text-gold-400/80 hover:text-gold-400 transition-colors"
                >
                  go to Holdings →
                </button>
              </div>
            </div>
          )}

          {/* Market outlook — the valuation signal. Deliberately placed ABOVE
              the allocation: the split is a consequence of where markets are,
              so the reasoning should be visible before the numbers it drives. */}
          {/* Valuation signal, still loading (~1s). Independent of the
              allocation fetch, so it resolves and fills in on its own. */}
          {!outlook && (
            <SectionSkeleton label="Valuation signal">
              <div className="space-y-2 max-w-3xl">
                <Bar w="w-full" />
                <Bar w="w-11/12" />
                <Bar w="w-2/3" />
              </div>
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-x-8 gap-y-4 mt-6">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="space-y-2">
                    <Bar w="w-24" h="h-2" />
                    <Bar w="w-16" h="h-5" />
                  </div>
                ))}
              </div>
            </SectionSkeleton>
          )}

          {outlook && (
            <div className="px-6 sm:px-8 py-6 border-b border-white/10">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Micro>Valuation signal</Micro>
                <button
                  onClick={refreshOutlook}
                  disabled={refreshingSignal}
                  className="font-body text-[11px] text-gold-400/80 hover:text-gold-400 disabled:opacity-40 transition-colors"
                >
                  {refreshingSignal ? 'refreshing…' : 'refresh'}
                </button>
              </div>

              {outlook.outlook.gap ? (
                <>
                  <p className="font-body text-sm text-white/70 mt-2 max-w-3xl leading-relaxed">
                    {outlook.outlook.summary}
                  </p>

                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-x-8 gap-y-4 mt-5">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <Micro>Gap vs its own norm</Micro>
                        <span className="px-1.5 py-px rounded bg-white/10 text-white/50 font-body text-[9px] uppercase tracking-wider">
                          computed
                        </span>
                      </div>
                      <div className={`font-display text-xl font-semibold tabular-nums mt-1 ${
                        outlook.outlook.gap.deviation > 0 ? 'text-gold-400' : 'text-white'
                      }`}>
                        {outlook.outlook.gap.deviation > 0 ? '+' : ''}
                        {(outlook.outlook.gap.deviation * 100).toFixed(1)}%
                      </div>
                    </div>
                    <div>
                      <Micro>S&amp;P vs own 10yr avg</Micro>
                      <div className="font-display text-xl font-semibold tabular-nums mt-1">
                        {outlook.outlook.gap.spVsOwnAvg > 0 ? '+' : ''}
                        {(outlook.outlook.gap.spVsOwnAvg * 100).toFixed(1)}%
                      </div>
                    </div>
                    <div>
                      <Micro>Nifty vs own 10yr avg</Micro>
                      <div className="font-display text-xl font-semibold tabular-nums mt-1">
                        {outlook.outlook.gap.niftyVsOwnAvg > 0 ? '+' : ''}
                        {(outlook.outlook.gap.niftyVsOwnAvg * 100).toFixed(1)}%
                      </div>
                    </div>
                    {outlook.outlook.depreciation && (
                      <div>
                        <div className="flex items-center gap-1.5">
                          <Micro>Expected INR depreciation</Micro>
                          {/* Marked as a projection, not an observation — the
                              standing rule is that a forecast must never be
                              presentable as a measured figure. */}
                          <span className="px-1.5 py-px rounded bg-white/10 text-white/50 font-body text-[9px] uppercase tracking-wider">
                            projected
                          </span>
                        </div>
                        <div className="font-display text-xl font-semibold tabular-nums mt-1">
                          {(outlook.outlook.depreciation.low * 100).toFixed(1)}–
                          {(outlook.outlook.depreciation.high * 100).toFixed(1)}%
                        </div>
                        <p className="font-body text-[10px] text-white/30 mt-0.5">
                          per year — derived from live REER, not a historical average
                        </p>
                      </div>
                    )}
                  </div>

                  {/* The per-segment P/E table was removed at the user's
                      request as irrelevant on this page. The DATA is not
                      removed and must not be: `segmentStanding` from the same
                      NSE read still drives the India split's weights via
                      `segmentValuationMultiplier()` (a segment trading rich
                      against large cap gets less new money). Each fund's row
                      already states the consequence in its own "Why" text,
                      which is where it is actionable. */}

                </>
              ) : (
                <p className="font-body text-sm text-white/40 mt-2 max-w-2xl">
                  {outlook.outlook.summary}
                </p>
              )}

              {outlook.outlook.unavailable.length > 0 && (
                <div className="mt-4 space-y-1">
                  {outlook.outlook.unavailable.map((u) => (
                    <div key={u} className="font-body text-[11px] text-amber-300/70">· {u}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* India sleeve — 75%+ of every rupee, so it gets equal billing
              with the US split rather than being left as a remainder. */}
          {/* Allocation, still loading (4–8s — the slow one). Covers the whole
              India + US block, since a single request produces all of it. */}
          {!data && (
            <>
              <SectionSkeleton label="India sleeve — across funds you already hold">
                <div className="space-y-3">
                  {[0, 1, 2, 3].map((i) => (
                    <div key={i} className="flex items-center gap-4">
                      <Bar w="w-1/2" />
                      <Bar w="w-20" className="ml-auto" />
                      <Bar w="w-12" />
                    </div>
                  ))}
                </div>
              </SectionSkeleton>

              <SectionSkeleton label="This month's US share">
                <div className="flex flex-wrap gap-x-10 gap-y-4">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="space-y-2">
                      <Bar w="w-28" h="h-2" />
                      <Bar w="w-20" h="h-5" />
                    </div>
                  ))}
                </div>
                <div className="space-y-3 mt-6">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="flex items-center gap-4">
                      <Bar w="w-1/3" />
                      <Bar w="w-16" className="ml-auto" />
                      <Bar w="w-16" />
                    </div>
                  ))}
                </div>
              </SectionSkeleton>
            </>
          )}

          {(data?.indiaPlan || data?.indiaError) && (
            <div className="px-6 sm:px-8 py-6 border-b border-white/10">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <Micro>India sleeve — across funds you already hold</Micro>
                {data.indiaPlan && (
                  <span className="font-display text-lg font-semibold tabular-nums">
                    {inr(data.indiaPlan.sleeveInr)}
                  </span>
                )}
              </div>

              {data.indiaError && (
                <p className="font-body text-sm text-amber-300/80 mt-3">{data.indiaError}</p>
              )}

              {data?.indiaPlan && data.indiaPlan.rows.length > 0 && (() => {
                // 🔴 ELSS IS NEVER OFFERED HERE. The SIP is stopped and the
                // user has said they do not intend to invest there again, so
                // an ELSS fund must not appear in the picker at all -- not
                // merely default to zero. Gold and sectoral stay available:
                // they are excluded from the AUTOMATIC split for sizing
                // reasons, not because the user ruled them out.
                const addable = data.indiaPlan.excluded.filter(
                  (e) => e.isin && e.segment !== 'elss' && !added.includes(e.isin),
                );
                const planRows = indiaPlanRows;
                const byKey = indiaByKey;
                const split = indiaSplit!;

                const anyPinned = split.rows.some((r) => r.pinned);

                return (
                  <>
                    <p className="font-body text-xs text-white/40 mt-2 leading-relaxed max-w-3xl">
                      Amounts are editable. Set one and the rest re-split around it, in proportion to
                      what was suggested for them — the sleeve total never changes.
                    </p>

                    <div className="overflow-x-auto mt-4">
                      <table className="w-full font-body text-sm">
                        <thead>
                          <tr className="border-b border-white/10">
                            <th className="text-left  font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5">Holding</th>
                            <th className="text-right font-normal text-[10px] uppercase tracking-[0.14em] text-white/55 pb-2.5">Invest</th>
                            <th className="hidden lg:table-cell text-right font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5">Share</th>
                            <th className="hidden lg:table-cell text-left font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5 pl-8">Why</th>
                          </tr>
                        </thead>
                        <tbody>
                          {planRows.map((r, i) => {
                            const cell = byKey.get(r.isin);
                            const amount = cell?.amountInr ?? 0;
                            const pinned = cell?.pinned ?? false;
                            return (
                              <tr key={`${r.isin}|${r.folioNo ?? ''}|${i}`} className="border-b border-white/[0.06] last:border-0">
                                <td className="py-3">
                                  <div className="text-white/85">{r.schemeName}</div>
                                  {r.altName && (
                                    <div className="text-white/40 text-xs mt-0.5">({r.altName})</div>
                                  )}
                                  <div className="text-white/30 text-xs mt-0.5">{r.segmentLabel}</div>
                                  {savedRows[r.isin] !== undefined && (
                                    /* What has actually been committed to THIS
                                       fund this month. The page could say the
                                       month was saved but not where the money
                                       went — which was the question. */
                                    <div className="font-body text-[10px] text-emerald-300/75 mt-1">
                                      {inr(savedRows[r.isin])} already invested
                                    </div>
                                  )}
                                  <div className="lg:hidden text-xs mt-1 tabular-nums text-white/45">
                                    {data.indiaPlan!.sleeveInr > 0
                                      ? ((amount / data.indiaPlan!.sleeveInr) * 100).toFixed(1)
                                      : '0.0'}% of sleeve
                                  </div>
                                  <div className="lg:hidden text-xs mt-1.5 leading-relaxed max-w-[16rem]">
                                    {pinned ? (
                                      <span className="text-gold-400/70">Set by you.</span>
                                    ) : (
                                      <span className="text-white/40">{r.reason}</span>
                                    )}
                                  </div>
                                </td>
                                <td className="py-3 text-right">
                                  <div className="inline-flex items-center rounded-md border border-white/15 bg-white/[0.04] focus-within:border-gold-400/60 transition-colors">
                                    <span className="pl-2 text-white/35 text-xs">₹</span>
                                    <input
                                      type="number"
                                      min={0}
                                      max={data.indiaPlan!.sleeveInr}
                                      value={amountsHidden ? '' : inputValue(r.isin, amount)}
                                      placeholder={amountsHidden ? MASK : '0'}
                                      readOnly={amountsHidden}
                                      aria-label={`Amount for ${r.schemeName}`}
                                      onChange={(e) => onAmountChange(r.isin, e.target.value, setPins)}
                                      onBlur={() => onAmountBlur(r.isin)}
                                      className={`w-[4.5rem] sm:w-24 bg-transparent px-1.5 py-1.5 text-right tabular-nums outline-none ${
                                        pinned ? 'text-gold-400 font-semibold' : 'text-white'
                                      }`}
                                    />
                                  </div>
                                  {pinned && (
                                    <button
                                      onClick={() => {
                                        setPins((prev) => {
                                          const next = { ...prev };
                                          delete next[r.isin];
                                          return next;
                                        });
                                        if (added.includes(r.isin)) {
                                          setAdded((prev) => prev.filter((x) => x !== r.isin));
                                        }
                                      }}
                                      className="block ml-auto mt-1 font-body text-[10px] text-white/35 hover:text-white/70 transition-colors"
                                    >
                                      {added.includes(r.isin) ? 'remove' : `undo · suggested ${inr(r.amountInr)}`}
                                    </button>
                                  )}
                                </td>
                                <td className="hidden lg:table-cell py-3 text-right tabular-nums text-white/45">
                                  {data.indiaPlan!.sleeveInr > 0
                                    ? ((amount / data.indiaPlan!.sleeveInr) * 100).toFixed(1)
                                    : '0.0'}%
                                </td>
                                {/* 🔴 An overridden row must NOT keep the engine's
                                    rationale. "Smallest holding in mid cap --
                                    topped up first" is a reason for a number the
                                    app chose; once the user sets it, that
                                    sentence would be explaining someone else's
                                    decision as if it were ours. */}
                                <td className="hidden lg:table-cell py-3 pl-8 text-white/45 text-xs leading-relaxed">
                                  {pinned ? (
                                    <span className="text-gold-400/70">Set by you.</span>
                                  ) : (
                                    r.reason
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {split.saturated && (
                      <p className="font-body text-xs text-amber-300/80 mt-3">
                        Your set amounts use the whole sleeve, so the remaining funds are at ₹0.
                      </p>
                    )}

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 mt-3">
                      {addable.length > 0 && (
                        <label className="flex flex-wrap items-center gap-2">
                          <span className="font-body text-xs text-white/45">Also invest in</span>
                          <select
                            value=""
                            onChange={(e) => {
                              const isin = e.target.value;
                              if (!isin) return;
                              setAdded((prev) => [...prev, isin]);
                              // Pinned immediately at zero: an added fund is
                              // under the user's control from the moment it
                              // appears, and must not silently draw money from
                              // the funds the engine did choose.
                              setPins((prev) => ({ ...prev, [isin]: 0 }));
                            }}
                            className="rounded-md border border-white/15 bg-navy-900 px-2 py-1.5 font-body text-xs text-white/80 outline-none focus:border-gold-400/60 max-w-[15rem] [&>option]:bg-navy-900 [&>option]:text-white/80"
                          >
                            <option value="">Choose a fund you hold…</option>
                            {addable.map((e) => (
                              <option key={e.isin as string} value={e.isin as string}>
                                {e.schemeName}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}

                      {(anyPinned || added.length > 0) && (
                        <button
                          onClick={() => {
                            setPins({});
                            setAdded([]);
                          }}
                          className="font-body text-xs text-gold-400/80 hover:text-gold-400 transition-colors"
                        >
                          Reset to suggested split
                        </button>
                      )}
                    </div>
                  </>
                );
              })()}

              {/* A missing segment is a SUGGESTION, never an auto-add. */}
              {data.indiaPlan?.gaps.map((g) => (
                <div key={g.segmentLabel} className="mt-4 rounded-lg border border-gold-400/30 bg-gold-400/5 px-4 py-3">
                  <div className="font-body text-[10px] uppercase tracking-[0.18em] text-gold-400/80">
                    Gap · {g.segmentLabel} ({(g.orphanedWeight * 100).toFixed(0)}% redistributed)
                  </div>
                  <p className="font-body text-xs text-white/60 mt-1.5 max-w-3xl leading-relaxed">{g.note}</p>
                </div>
              ))}

              {data?.indiaPlan && data.indiaPlan.excluded.length > 0 && (() => {
                const shown = data.indiaPlan.excluded.filter(
                  (e) => !(e.isin && added.includes(e.isin)),
                );
                if (shown.length === 0) return null;
                return (
                  <div className="mt-4">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <Micro>Held, but not topped up</Micro>
                      <span className="font-body text-[11px] text-white/35">
                        {shown.length} fund{shown.length === 1 ? '' : 's'}
                      </span>
                      <button
                        onClick={() => setShowNotToppedUp((v) => !v)}
                        aria-expanded={showNotToppedUp}
                        className="font-body text-[11px] text-gold-400/80 hover:text-gold-400 transition-colors"
                      >
                        {showNotToppedUp ? 'hide' : 'show'}
                      </button>
                    </div>
                    {showNotToppedUp && (
                      <div className="mt-2 space-y-1">
                        {shown.map((e, i) => (
                          <div key={`${e.schemeName}|${i}`} className="font-body text-[11px] text-white/35">
                            · <span className="text-white/55">{e.schemeName}</span> — {e.why}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          )}

          {/* ── Exit review ──────────────────────────────────────────────
              Post-tax, and deliberately quiet. Nothing is recommended for
              exit without a measured switching edge, so what surfaces here is
              only what holds regardless of any view on markets: lock-in state
              and long-term-gate timing. "Hold" is stated with its arithmetic
              rather than implied by silence — the absence of an alert is not
              something a user can act on or check. */}
          {exitReview && (
            <div className="px-6 sm:px-8 py-6 border-b border-white/10">
              <div className="flex flex-wrap items-baseline justify-between gap-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Micro>Exit review · post-tax</Micro>
                  <button
                    onClick={() => setShowExitReview((v) => !v)}
                    aria-expanded={showExitReview}
                    className="font-body text-[11px] text-gold-400/80 hover:text-gold-400 transition-colors"
                  >
                    {showExitReview ? 'hide' : 'show'}
                  </button>
                </div>
                {/* The counts stay visible while collapsed. They ARE the
                    finding — "34 hold" is the answer, and hiding it behind a
                    toggle would leave the section saying nothing. */}
                <span className="font-body text-[11px] text-white/35">
                  {exitReview.counts.hold} hold · {exitReview.counts.waitForGate} timing ·{' '}
                  {exitReview.counts.cannotEvaluate} need more history
                </span>
              </div>

              {showExitReview && (exitReview.actionable.length === 0 ? (
                <p className="font-body text-sm text-white/50 mt-3 max-w-3xl leading-relaxed">
                  Nothing to act on. Every holding with a complete transaction history costs more to
                  exit — in tax and charges — than holding it does, so none is worth selling on the
                  information available.
                </p>
              ) : (
                <div className="space-y-2.5 mt-4">
                  {exitReview.actionable.map((a) => (
                    <div
                      key={a.key}
                      className="rounded-lg border border-amber-400/25 bg-amber-400/[0.04] px-4 py-3"
                    >
                      <div className="flex flex-wrap items-baseline gap-x-2.5">
                        <span className="px-1.5 py-px rounded bg-amber-400/15 text-amber-300/85 font-body text-[9px] uppercase tracking-wider">
                          {a.verdict === 'wait_for_gate' ? 'timing' : 'consider'}
                        </span>
                        <span className="font-body text-sm text-white/80">{a.headline}</span>
                      </div>
                      <div className="font-body text-[11px] text-white/40 mt-1">{a.schemeName}</div>
                      <p className="font-body text-xs text-white/50 mt-1.5 max-w-3xl leading-relaxed">
                        {a.detail}
                      </p>
                    </div>
                  ))}
                </div>
              ))}

              {showExitReview && exitReview.counts.cannotEvaluate > 0 && (
                <p className="font-body text-[11px] text-white/30 mt-3 max-w-3xl leading-relaxed">
                  {exitReview.counts.cannotEvaluate} holding(s) have no complete transaction history,
                  so their tax cannot be worked out and they are excluded rather than estimated. A
                  since-inception CAS closes this.
                </p>
              )}
            </div>
          )}

          {/* Allocation */}
          {plan && (
            <>
              {/* Why the US share is what it is this month. Without this the
                  percentages look arbitrary — and worse, a changed number
                  would look like a bug rather than the signal working. */}
              {data.tilt && (
                <div className="px-6 sm:px-8 py-5 border-b border-white/10">
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <Micro>This month&apos;s US share</Micro>
                    <span className="font-body text-xs text-white/50">
                      {(data.tilt.low * 100).toFixed(0)}–{(data.tilt.high * 100).toFixed(0)}% suggested
                      {Math.abs(data.tilt.base - data.tilt.neutralTarget) > 0.001 && (
                        <span className="text-white/30">
                          {' '}· neutral would be {(data.tilt.neutralTarget * 100).toFixed(0)}%
                        </span>
                      )}
                    </span>
                  </div>
                  <p className="font-body text-sm text-white/60 mt-2 max-w-3xl leading-relaxed">
                    {data.tilt.reason}
                  </p>
                  {data.tilt.tension && (
                    <div className="mt-3 rounded-lg border border-amber-400/30 bg-amber-400/5 px-4 py-3">
                      <div className="font-body text-[10px] uppercase tracking-[0.18em] text-amber-300/80">
                        Signals disagree
                      </div>
                      <p className="font-body text-xs text-amber-200/90 mt-1.5 max-w-3xl leading-relaxed">
                        {data.tilt.tension}
                      </p>
                    </div>
                  )}
                </div>
              )}

              {/* Figure strip — hairline dividers, no boxes */}
              <div className="grid grid-cols-2 lg:grid-cols-4 divide-x divide-white/10 border-b border-white/10">
                {[
                  {
                    label: `US sleeve · ${(data.targets.total * 100).toFixed(1)}%`,
                    value: inr(plan.usTotalInr),
                    lead: true,
                  },
                  { label: `ETFs · ${(data.targets.etf * 100).toFixed(1)}%`,   value: inr(plan.etfSleeveInr) },
                  { label: `Stocks · ${(data.targets.stock * 100).toFixed(1)}%`, value: inr(plan.stockSleeveInr) },
                  { label: 'India sleeve',    value: inr(plan.remainderInr) },
                ].map((k) => (
                  <div key={k.label} className="px-6 sm:px-8 py-6">
                    <Micro>{k.label}</Micro>
                    <div
                      className={`font-display text-[26px] font-semibold tabular-nums mt-2 ${
                        k.lead ? 'text-gold-400' : 'text-white'
                      }`}
                    >
                      {k.value}
                    </div>
                  </div>
                ))}
              </div>

              {/* The "US sleeve by bucket" tiles and the per-row Part 1 / Part 2
                  columns were removed at the user's request -- the horizon split
                  is not something they act on when placing this month's money.
                  🔴 The VALUES are deliberately still computed and kept: the
                  server returns `plan.bucketTotals` and a per-row `buckets`,
                  and `applyUsPins` still rescales each row's buckets when its
                  amount is overridden. Removing the display must not become
                  removing the data. */}

              {([['Exchange-traded funds', etfRows], ['Individual stocks', stockRows]] as const).map(
                ([title, rows]) => {
                  // This table's OWN total. ETFs and stocks are separate sleeves
                  // (rule 52), so a row's share must be taken against the sleeve
                  // it belongs to, never the combined US figure.
                  const sleeveInr = rows.reduce((acc, r) => acc + r.amountInr, 0);
                  return (
                  <div key={title} className="px-6 sm:px-8 py-6 border-b border-white/10">
                    <Micro>{title}</Micro>
                    {rows.length === 0 ? (
                      <p className="font-body text-sm text-white/40 mt-3">No existing holdings in this sleeve.</p>
                    ) : (
                      <div className="overflow-x-auto mt-4">
                        <table className="w-full font-body text-sm">
                          <thead>
                            <tr className="border-b border-white/10">
                              <th className="text-left  font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5 pt-1.5">Holding</th>
                              <th className="text-right font-normal text-[10px] uppercase tracking-[0.14em] text-white/55 pb-2.5 pt-1.5">Invest</th>
                              <th className="hidden lg:table-cell text-right font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5 pt-1.5">Share</th>
                              <th className="hidden lg:table-cell text-right font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5 pt-1.5">USD</th>
                              <th className="hidden lg:table-cell text-left font-normal text-[10px] uppercase tracking-[0.14em] text-white/35 pb-2.5 pt-1.5 pl-8">Why</th>
                            </tr>
                          </thead>
                          <tbody>
                            {rows.map((r) => (
                              <tr key={r.key} className="border-b border-white/[0.06] last:border-0">
                                <td className="py-3.5">
                                  <div className="font-display font-semibold tracking-wide">{r.symbol}</div>
                                  {r.name && <div className="text-white/35 text-xs mt-0.5">{r.name}</div>}
                                  {savedRows[r.key] !== undefined && (
                                    /* What has actually been committed to THIS
                                       fund this month. The page could say the
                                       month was saved but not where the money
                                       went — which was the question. */
                                    <div className="font-body text-[10px] text-emerald-300/75 mt-1">
                                      {inr(savedRows[r.key])} already invested
                                    </div>
                                  )}
                                  <div className="lg:hidden text-xs mt-1 tabular-nums text-white/45">
                                    {sleeveInr > 0 ? ((r.amountInr / sleeveInr) * 100).toFixed(1) : '0.0'}% of sleeve
                                    {' · '}
                                    {r.amountUsd === null ? '—' : amountsHidden ? MASK : '$' + r.amountUsd.toFixed(2)}
                                  </div>
                                  <div className="lg:hidden text-xs mt-1.5 leading-relaxed max-w-[15rem]">
                                    {r.pinned ? <span className="text-gold-400/70">Set by you. </span> : null}
                                    <span className="text-white/40">{r.reason}</span>
                                  </div>
                                </td>
                                <td className="py-3.5 text-right">
                                  <div className="inline-flex items-center rounded-md border border-white/15 bg-white/[0.04] focus-within:border-gold-400/60 transition-colors">
                                    <span className="pl-2 text-white/35 text-xs">₹</span>
                                    <input
                                      type="number"
                                      min={0}
                                      value={amountsHidden ? '' : inputValue(r.key, r.amountInr)}
                                      placeholder={amountsHidden ? MASK : '0'}
                                      readOnly={amountsHidden}
                                      aria-label={`Amount for ${r.symbol}`}
                                      onChange={(e) => onAmountChange(r.key, e.target.value, setUsPins)}
                                      onBlur={() => onAmountBlur(r.key)}
                                      className={`w-[4.5rem] sm:w-24 bg-transparent px-1.5 py-1.5 text-right tabular-nums outline-none ${
                                        r.pinned ? 'text-gold-400 font-semibold' : 'text-white'
                                      }`}
                                    />
                                  </div>
                                  {r.pinned && (
                                    <button
                                      onClick={() =>
                                        setUsPins((prev) => {
                                          const next = { ...prev };
                                          delete next[r.key];
                                          return next;
                                        })
                                      }
                                      className="block ml-auto mt-1 font-body text-[10px] text-white/35 hover:text-white/70 transition-colors"
                                    >
                                      undo
                                    </button>
                                  )}
                                </td>
                                <td className="hidden lg:table-cell py-3.5 text-right tabular-nums text-white/45">
                                  {sleeveInr > 0 ? ((r.amountInr / sleeveInr) * 100).toFixed(1) : '0.0'}%
                                </td>
                                <td className="hidden lg:table-cell py-3.5 text-right tabular-nums text-white/45">
                                  {r.amountUsd === null ? '—' : amountsHidden ? MASK : '$' + r.amountUsd.toFixed(2)}
                                </td>
                                <td className="hidden lg:table-cell py-3.5 pl-8 text-white/45 text-xs leading-relaxed max-w-md">
                                  {r.pinned ? <span className="text-gold-400/70">Set by you. </span> : null}
                                  {r.reason}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    {rows.some((r) => r.pinned) && (
                      <button
                        onClick={() =>
                          setUsPins((prev) => {
                            const next = { ...prev };
                            for (const r of rows) delete next[r.key];
                            return next;
                          })
                        }
                        className="mt-3 font-body text-xs text-gold-400/80 hover:text-gold-400 transition-colors"
                      >
                        Reset {title.toLowerCase()} to suggested
                      </button>
                    )}
                  </div>
                  );
                },
              )}

              {plan.warnings.length > 0 && (
                <div className="px-6 sm:px-8 py-5 border-b border-white/10 space-y-1.5">
                  {plan.warnings.map((w) => (
                    <div key={w} className="font-body text-xs text-gold-400/80 flex gap-2">
                      <span aria-hidden>·</span>
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

        </div>
      </div>

      {/* Floating save. Only rendered once there is a plan to save -- a button
          that cannot do anything is worse than no button.

          It sits above the mobile nav bar (bottom-20) so it never covers it. */}
      {typeof document !== 'undefined' && (indiaPlanRows.length > 0 || etfRows.length > 0 || stockRows.length > 0) && createPortal(
        <div className="fixed right-4 bottom-20 sm:bottom-6 z-40 flex flex-col items-end gap-1.5">
          {savedMonths?.includes(monthKey(new Date())) && (
            <span className="font-body text-[10px] text-white/45 bg-navy-900/90 rounded px-2 py-1 backdrop-blur">
              {monthKey(new Date())} already saved — saving again replaces it
            </span>
          )}
          {/* States the scope BEFORE the press. Suggested amounts are not
              saved, and a page full of them next to "Save this month" implies
              otherwise unless it is said out loud. */}
          <span className="font-body text-[10px] bg-navy-900/90 rounded px-2 py-1 backdrop-blur text-white/45">
            {pendingSave.count === 0 ? (
              <span className="text-amber-300/80">Type an amount to save a fund</span>
            ) : (
              <>
                Saves {pendingSave.count} fund{pendingSave.count === 1 ? '' : 's'} you set ·{' '}
                {inr(pendingSave.totalInr)}
              </>
            )}
          </span>
          <button
            onClick={() => saveMonth()}
            disabled={saving || pendingSave.count === 0}
            className="rounded-full bg-gold-400 text-navy-900 font-body font-semibold text-sm px-5 py-3 shadow-lg hover:bg-gold-500 disabled:opacity-50 transition-colors"
          >
            {saving ? 'Saving…' : 'Save this month'}
          </button>
        </div>,
        document.body,
      )}
      {/* Re-save confirmation. Driven by the server's 409, so it describes what
          is actually on record rather than what this tab last saw. */}
      {typeof document !== 'undefined' && confirmSave && createPortal(
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-2xl border border-white/10 bg-navy-900 p-6 shadow-2xl">
            <h2 className="font-display text-lg font-semibold text-white">
              {confirmSave.month} is already saved
            </h2>
            <p className="font-body text-sm text-white/60 mt-2 leading-relaxed">
              {confirmSave.rowCount} funds on record, totalling {inr(confirmSave.totalInr)}. Do you
              want to save again?
            </p>
            <p className="font-body text-xs text-white/40 mt-3 leading-relaxed">
              Only the funds whose amounts have changed will be written. Anything you have not
              altered keeps its recorded figure, and funds already saved are never removed.
            </p>
            <div className="flex gap-3 mt-5">
              <button
                onClick={() => saveMonth(true)}
                disabled={saving}
                className="flex-1 rounded-lg bg-gold-400 text-navy-900 font-body font-semibold text-sm py-2.5 hover:bg-gold-500 disabled:opacity-50 transition-colors"
              >
                {saving ? 'Saving…' : 'Yes, save changes'}
              </button>
              <button
                onClick={() => setConfirmSave(null)}
                disabled={saving}
                className="flex-1 rounded-lg border border-white/15 font-body text-sm text-white/70 py-2.5 hover:bg-white/5 disabled:opacity-50 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </AppShell>
  );
}
