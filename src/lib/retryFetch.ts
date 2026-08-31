// src/lib/retryFetch.ts
// ─────────────────────────────────────────────────────────────────────────────
// Client-side fetch with retry, for reads whose failure is transient.
//
// ── Why this exists ──────────────────────────────────────────────────────
// The Investment pages load through routes that fan out to Firestore, AMFI,
// NSE and INDmoney. A cold first request occasionally loses one of those — the
// Admin SDK has to mint a Google OAuth token before its first read, and that
// whole chain runs concurrently on page load. Observed repeatedly: the API
// returned all 21 holdings when called a second later, while the page that had
// just asked for them showed "Nothing recorded yet".
//
// The server already retries Firestore internally (withFirestoreRetry). This
// is the client half: one more attempt after a short pause turns a cosmetic
// "your portfolio is empty" into a correct render.
//
// ⚠️ READS ONLY. Never wrap a POST/DELETE in this — a retried write can apply
// twice. Every caller here is a GET.
// ─────────────────────────────────────────────────────────────────────────────

export interface RetryOptions {
  /** Extra attempts after the first. Two is plenty for a cold-start blip. */
  retries?: number;
  /** Base pause in ms; doubles each attempt. */
  delayMs?: number;
  /**
   * Given a parsed body, is this a SOFT failure worth retrying?
   *
   * Needed because these routes deliberately answer 200 with an error field
   * rather than a 5xx — a partial page beats a blank one. That design means
   * status code alone cannot tell success from failure, so the caller says.
   */
  isSoftFailure?: (body: unknown) => boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * GETs a JSON endpoint, retrying transport errors, 5xx, and any body the
 * caller flags as a soft failure. Returns the last body received — a caller
 * that still gets an error field can render it, which is the honest outcome
 * once retries are exhausted.
 */
export async function fetchJsonWithRetry<T>(
  url: string,
  { retries = 2, delayMs = 400, isSoftFailure }: RetryOptions = {},
): Promise<{ ok: boolean; status: number; body: T | null }> {
  let last: { ok: boolean; status: number; body: T | null } = { ok: false, status: 0, body: null };

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(delayMs * 2 ** (attempt - 1));

    try {
      const res = await fetch(url, { cache: 'no-store' });
      let body: T | null = null;
      try {
        body = (await res.json()) as T;
      } catch {
        body = null;
      }
      last = { ok: res.ok, status: res.status, body };

      // 4xx is a real answer — the caller is not permitted, or asked wrongly.
      // Retrying cannot change it, so stop.
      if (res.status >= 400 && res.status < 500) return last;
      if (res.ok && !(isSoftFailure?.(body) ?? false)) return last;
    } catch {
      last = { ok: false, status: 0, body: null };
    }
  }

  return last;
}
