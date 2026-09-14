'use client';
// src/components/investments/AmountPrivacy.tsx
//
// "Hide amounts" for the investments pages — the eye toggle INDmoney and most
// broker apps put on a portfolio screen. With it on, every rupee and dollar
// figure renders as a mask while PERCENTAGES stay visible, so the page is still
// useful to glance at in front of someone else.
//
// 🔴 ONE OWNER (CLAUDE.md rule 58). The three pages each defined their own
// identical `inr()` before this; the mask would otherwise have had to be added
// three times and kept in step by hand. Every money figure on Horizon, Goals
// and Holdings now formats through `formatInr()` here.
//
// 🔴 THE PREFERENCE IS SHARED ACROSS THE THREE PAGES AND SURVIVES A RELOAD.
// Hiding amounts on Holdings and then opening Goals must not suddenly reveal
// them — that would defeat the point of the toggle at exactly the moment it is
// relied on. It lives in localStorage (a per-device display preference, not
// portfolio data, so rule 1 does not apply) and every mounted consumer updates
// together via useSyncExternalStore, including other open tabs.

import { useCallback, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'dutta.investments.hideAmounts';

/** What a hidden amount renders as. */
export const MASK = '•••••';

/** The one rupee formatter for the investments pages. */
export function formatInr(n: number): string {
  return '₹' + Math.round(n).toLocaleString('en-IN');
}

// ── the shared preference ──────────────────────────────────────────────────

// In-memory fallback for when storage is unavailable (private mode, blocked
// site data). The toggle then still works for the session instead of silently
// doing nothing.
let memory = false;
const listeners = new Set<() => void>();

function read(): boolean {
  try {
    const v = window.localStorage.getItem(STORAGE_KEY);
    return v === null ? memory : v === '1';
  } catch {
    return memory;
  }
}

function write(hidden: boolean): void {
  memory = hidden;
  try {
    window.localStorage.setItem(STORAGE_KEY, hidden ? '1' : '0');
  } catch {
    // Storage blocked — `memory` carries it for this session.
  }
  for (const l of listeners) l();
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  // Another tab toggling it should hide amounts here too.
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEY) onChange();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/**
 * `[hidden, toggle]`. The server snapshot is "shown", so the first paint
 * matches the server render and the preference applies on hydration.
 */
export function useHideAmounts(): [boolean, () => void] {
  const hidden = useSyncExternalStore(subscribe, read, () => false);
  const toggle = useCallback(() => write(!read()), []);
  return [hidden, toggle];
}

// ── the button ─────────────────────────────────────────────────────────────

export function HideAmountsToggle({ hidden, onToggle }: { hidden: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={hidden}
      aria-label={hidden ? 'Show amounts' : 'Hide amounts'}
      title={hidden ? 'Show amounts' : 'Hide amounts'}
      className={`inline-flex items-center justify-center h-9 w-9 rounded-full border transition-colors ${
        hidden
          ? 'border-gold-400/60 text-gold-400 bg-gold-400/10'
          : 'border-white/15 text-white/60 hover:border-white/40 hover:text-white'
      }`}
    >
      {hidden ? (
        // Closed eye — amounts are hidden.
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
          <path d="M3 10c2.5 3.5 5.5 5 9 5s6.5-1.5 9-5" />
          <path d="M6 13.5 4.5 16M12 15v3M18 13.5l1.5 2.5" />
        </svg>
      ) : (
        // Open eye — amounts are shown.
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z" />
          <circle cx="12" cy="12" r="2.8" />
        </svg>
      )}
    </button>
  );
}
