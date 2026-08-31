// src/lib/investments/casReminder.ts
// ─────────────────────────────────────────────────────────────────────────────
// When to ask for a CAS, and when to stay quiet.
//
// PURE — no I/O. Directly unit-testable, same discipline as goals.ts.
//
// ── Why a cadence at all ─────────────────────────────────────────────────
// A CAS unlocks acquisition dates, and without them tax and ELSS lock-in
// cannot be computed for ANY holding. So the app has a real reason to ask.
// But it is the same ask every single visit, and a prompt that never changes
// is one the user stops seeing — the same failure as the append-only conflict
// list in §45, and the "token expired" line that had to be removed.
//
// So: ask at most once every six months. A CAS is a half-yearly document by
// default (SEBI mandates half-yearly when there are no transactions), so
// asking more often than the statement is even reissued is pure noise.
//
// Dismissing and uploading both reset the clock. That is deliberate — if the
// user has decided not to do it now, repeating the request tomorrow does not
// change their answer, it just erodes the prompt's credibility for when it
// matters.
// ─────────────────────────────────────────────────────────────────────────────

export type CasAction = 'uploaded' | 'dismissed';

export interface CasReminderRecord {
  /** Epoch ms of the last upload or dismissal. */
  at: number;
  action: CasAction;
}

/** Six months. Matches the statutory minimum CAS reissue cadence. */
export const CAS_REMINDER_INTERVAL_DAYS = 182;

const MS_PER_DAY = 86_400_000;

export interface CasPromptState {
  /** Render the prompt? */
  show: boolean;
  /** Days until it returns, when currently suppressed. */
  daysUntilDue: number;
  /** Why it is or isn't showing — surfaced so the UI never has to guess. */
  reason:
    | 'never_asked'
    | 'due_again'
    | 'nothing_to_fix'
    | 'recently_uploaded'
    | 'recently_dismissed';
}

/**
 * Decides whether to show the CAS prompt.
 *
 * `holdingsMissingDates` gates everything: if nothing needs a CAS, the prompt
 * must not appear regardless of how long it has been. Asking for a document
 * that would change nothing is worse than not asking.
 */
export function casPromptState(opts: {
  holdingsMissingDates: number;
  last: CasReminderRecord | null;
  now?: number;
}): CasPromptState {
  const now = opts.now ?? Date.now();

  if (opts.holdingsMissingDates === 0) {
    return { show: false, daysUntilDue: 0, reason: 'nothing_to_fix' };
  }
  if (!opts.last) {
    return { show: true, daysUntilDue: 0, reason: 'never_asked' };
  }

  const elapsedDays = (now - opts.last.at) / MS_PER_DAY;
  if (elapsedDays >= CAS_REMINDER_INTERVAL_DAYS) {
    return { show: true, daysUntilDue: 0, reason: 'due_again' };
  }

  return {
    show: false,
    daysUntilDue: Math.ceil(CAS_REMINDER_INTERVAL_DAYS - elapsedDays),
    reason: opts.last.action === 'uploaded' ? 'recently_uploaded' : 'recently_dismissed',
  };
}
