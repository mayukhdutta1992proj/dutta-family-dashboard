'use client';
// src/app/investments/indmoney-done/page.tsx
// Landing page for the end of the INDmoney OAuth round trip.
//
// WHY A POPUP AND NOT AN IFRAME: INDmoney's login page sets X-Frame-Options /
// frame-ancestors, as every credible OAuth provider does — precisely so a
// wrapping page cannot observe or capture what you type. Framing it is not a
// styling limitation to work around; it is the protection working. A popup
// keeps the login on indmoney.com's own origin, where it belongs.
//
// This page is what the popup lands on. It tells the opener what happened and
// closes itself, so the user is returned to the Investment Horizon page they
// started from with its state intact. Opened directly (no opener), it just
// redirects there instead.

import { useEffect, useState } from 'react';

const MESSAGES: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: 'INDmoney connected — read-only portfolio access.' },
  denied: { ok: false, text: 'Connection cancelled at INDmoney.' },
  expired: { ok: false, text: 'The connection attempt timed out. Please try again.' },
  invalid: { ok: false, text: 'INDmoney returned an unexpected response.' },
  state_mismatch: { ok: false, text: 'Security check failed — connection refused.' },
  exchange_failed: { ok: false, text: 'Could not complete the connection with INDmoney.' },
};

export default function IndmoneyDonePage() {
  const [text, setText] = useState('Finishing up…');

  useEffect(() => {
    const status = new URLSearchParams(window.location.search).get('ind') ?? 'invalid';
    const msg = MESSAGES[status] ?? MESSAGES.invalid;
    // Deferred: a setState as the first synchronous statement of an effect
    // trips the set-state-in-effect rule. Same fix as PROJECT_MEMORY §23.
    queueMicrotask(() => setText(msg.text));

    // Same-origin only: never post the result to an arbitrary opener.
    if (window.opener && !window.opener.closed) {
      try {
        window.opener.postMessage({ type: 'indmoney-oauth', status }, window.location.origin);
      } catch {
        // Opener gone or cross-origin — fall through to the redirect below.
      }
      const t = setTimeout(() => window.close(), 900);
      return () => clearTimeout(t);
    }

    // Opened directly rather than as a popup — just go back to the page.
    const t = setTimeout(() => {
      window.location.href = `/investments?ind=${encodeURIComponent(status)}`;
    }, 900);
    return () => clearTimeout(t);
  }, []);

  return (
    <div className="min-h-screen flex items-center justify-center bg-navy-900 px-6">
      <div className="text-center">
        <div className="h-px w-10 bg-gold-400 mx-auto mb-5" />
        <p className="font-body text-sm text-white/70">{text}</p>
        <p className="font-body text-[11px] text-white/30 mt-2">This window will close by itself.</p>
      </div>
    </div>
  );
}
