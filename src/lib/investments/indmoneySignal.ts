// src/lib/investments/indmoneySignal.ts
// ─────────────────────────────────────────────────────────────────────────────
// Traffic-light status for the INDmoney data feed.
//
// PURE — no I/O. Directly unit-testable, same discipline as goals.ts.
//
// ── Why this exists ──────────────────────────────────────────────────────
// The page used to print whatever prose the last import returned. That put a
// single sentence in charge of describing several independent things at once,
// and it got them wrong: a payload-parsing bug produced
// "INDmoney returned no mutual-fund holdings. It may not expose them for this
// account." while the account was connected and holding 18 funds. The message
// stated a conclusion about INDmoney's coverage that the app had no basis for.
//
// So status is now decomposed into FOUR INDEPENDENT FACETS, each answering one
// question and each able to be green while another is red:
//
//   connection — is there a usable authorisation?
//   fetch      — did the last attempt actually return rows?
//   coverage   — were the rows that came back all provable?
//   freshness  — how old is what we are showing?
//
// The overall light is the WORST facet, never an average — a green average
// hiding a red component is exactly the failure this replaces.
//
// ── Unknown is not failure ───────────────────────────────────────────────
// `connected: null` means Firestore could not be read, not that the account is
// disconnected. That is amber ("can't tell"), never red. Reporting a confident
// negative from missing information is the same class of bug as the message
// this module removes.
// ─────────────────────────────────────────────────────────────────────────────

export type SignalLevel = 'green' | 'amber' | 'red';

export type FacetId = 'connection' | 'fetch' | 'coverage' | 'freshness';

export interface SignalFacet {
  id: FacetId;
  label: string;
  level: SignalLevel;
  /** One line, plain language. Shown beside the light. */
  detail: string;
}

export interface IndmoneySignal {
  /** The worst facet — see the header note. */
  level: SignalLevel;
  headline: string;
  facets: SignalFacet[];
}

/** What the last import recorded. Persisted so status survives a page reload. */
export interface SyncRecord {
  /** Epoch ms. */
  at: number;
  ok: boolean;
  /** Rows INDmoney returned. */
  found: number;
  /** Rows that proved out and were written. */
  imported: number;
  /** Distinct schemes touched (the ledger keys on scheme). */
  schemes: number;
  /** Rows returned but not written, awaiting a human. */
  needsReview: number;
  error?: string | null;
}

export interface SignalInputs {
  /** Are client credentials configured at all? */
  configured: boolean;
  /** true / false / null = could not determine. */
  connected: boolean | null;
  expired?: boolean;
  canRefresh?: boolean;
  lastSync?: SyncRecord | null;
  now?: number;
}

/**
 * Data older than this is amber. INDmoney is a daily-refresh source
 * (`SOURCES` in provenance.ts), so two days allows for a weekend or a missed
 * run without crying wolf.
 */
export const FRESH_DAYS = 2;

/**
 * Older than this is red. A fortnight is long enough that NAVs, units and any
 * allocation drawn from them should not be presented as current.
 */
export const STALE_DAYS = 14;

const RANK: Record<SignalLevel, number> = { green: 0, amber: 1, red: 2 };

export function worst(levels: SignalLevel[]): SignalLevel {
  return levels.reduce<SignalLevel>((acc, l) => (RANK[l] > RANK[acc] ? l : acc), 'green');
}

function daysBetween(from: number, to: number): number {
  return (to - from) / 86_400_000;
}

/** "3 days ago", "just now" — the age matters more than the timestamp here. */
export function describeAge(days: number): string {
  if (days < 1 / 24) return 'just now';
  if (days < 1) return `${Math.round(days * 24)}h ago`;
  if (days < 2) return 'yesterday';
  return `${Math.floor(days)} days ago`;
}

/**
 * Connection state, carried by the LAMP rather than by prose.
 *
 * The detail line is deliberately EMPTY when green: "Connected, read-only
 * (portfolio:read)." was a sentence the user had to read on every visit to
 * learn that nothing was wrong. The colour already says that. Amber and red
 * keep a terse line because those ARE actionable — and a lamp with no text at
 * all would leave a screen-reader user with only a colour.
 *
 * The three states, as specified:
 *   green  — synced
 *   amber  — token expired (renews itself; nothing to do)
 *   red    — cannot refresh, sign-in required
 */
function connectionFacet(i: SignalInputs): SignalFacet {
  const facet = (level: SignalLevel, detail: string): SignalFacet => ({
    id: 'connection',
    label: 'Connection',
    level,
    detail,
  });

  if (!i.configured) return facet('red', 'Not set up on this deployment.');
  if (i.connected === null) return facet('amber', 'Status could not be checked.');
  if (i.connected === false) return facet('red', 'Authentication required.');
  if (i.expired && !i.canRefresh) return facet('red', 'Authentication required.');
  if (i.expired) return facet('amber', 'Token expired.');
  return facet('green', '');
}

function fetchFacet(i: SignalInputs): SignalFacet {
  const s = i.lastSync;
  if (!s) {
    return {
      id: 'fetch',
      label: 'Last fetch',
      level: 'amber',
      detail: 'No sync recorded yet — nothing has been pulled from INDmoney.',
    };
  }
  if (!s.ok) {
    return {
      id: 'fetch',
      label: 'Last fetch',
      level: 'red',
      detail: s.error ? `Last sync failed: ${s.error}` : 'The last sync failed.',
    };
  }
  if (s.found === 0) {
    return {
      id: 'fetch',
      label: 'Last fetch',
      level: 'amber',
      // Deliberately does NOT claim INDmoney lacks the data — that was the
      // old message's error. Zero rows has several possible causes.
      detail: 'The last sync returned no rows. Nothing was changed.',
    };
  }
  return {
    id: 'fetch',
    label: 'Last fetch',
    level: 'green',
    detail: `${s.found} row${s.found === 1 ? '' : 's'} returned from INDmoney.`,
  };
}

function coverageFacet(i: SignalInputs): SignalFacet {
  const s = i.lastSync;
  if (!s || !s.ok || s.found === 0) {
    return {
      id: 'coverage',
      label: 'Coverage',
      level: 'amber',
      detail: 'Nothing to judge yet.',
    };
  }
  if (s.imported === 0) {
    return {
      id: 'coverage',
      label: 'Coverage',
      level: 'red',
      detail: `All ${s.found} rows failed the units × NAV check — none were written.`,
    };
  }
  if (s.needsReview > 0) {
    return {
      id: 'coverage',
      label: 'Coverage',
      level: 'amber',
      detail: `${s.imported} of ${s.found} rows written; ${s.needsReview} could not be proven and need your eye.`,
    };
  }
  return {
    id: 'coverage',
    label: 'Coverage',
    level: 'green',
    detail: `All ${s.found} rows proven and written across ${s.schemes} scheme${s.schemes === 1 ? '' : 's'}.`,
  };
}

function freshnessFacet(i: SignalInputs): SignalFacet {
  const s = i.lastSync;
  const now = i.now ?? Date.now();
  if (!s || !s.ok) {
    return {
      id: 'freshness',
      label: 'Freshness',
      level: 'amber',
      detail: 'No successful sync to age.',
    };
  }
  const days = daysBetween(s.at, now);
  const age = describeAge(days);
  if (days > STALE_DAYS) {
    return {
      id: 'freshness',
      label: 'Freshness',
      level: 'red',
      detail: `Last synced ${age} — too old to present as current.`,
    };
  }
  if (days > FRESH_DAYS) {
    return {
      id: 'freshness',
      label: 'Freshness',
      level: 'amber',
      detail: `Last synced ${age}.`,
    };
  }
  return {
    id: 'freshness',
    label: 'Freshness',
    level: 'green',
    detail: `Synced ${age}.`,
  };
}

const HEADLINE: Record<SignalLevel, string> = {
  green: 'INDmoney data is current',
  amber: 'INDmoney data needs attention',
  red: 'INDmoney data is not usable',
};

export function computeIndmoneySignal(inputs: SignalInputs): IndmoneySignal {
  const facets = [
    connectionFacet(inputs),
    fetchFacet(inputs),
    coverageFacet(inputs),
    freshnessFacet(inputs),
  ];
  const level = worst(facets.map((f) => f.level));
  return { level, headline: HEADLINE[level], facets };
}
