'use client';
// src/contexts/AuthContext.tsx
//
// Session state is driven entirely by our own OTP/admin login system
// (httpOnly cookie + localStorage mirror for client-side UI state).
// Firebase Auth is not used for sign-in — see /api/auth/verify-otp and
// /api/auth/session for the actual authentication logic.
//
// OFFLINE BEHAVIOR (deliberate design):
//   - Once genuinely logged in online, the app remembers that across a
//     full close/reopen (localStorage, not sessionStorage) — so someone
//     who loses connectivity, or closes the app while offline, can still
//     open it and view whatever's been cached for offline access. This is
//     NOT a way to authenticate someone who has never logged in before —
//     it only continues a session that was already verified server-side.
//   - The moment connectivity returns, the app immediately (not waiting
//     for the routine 60s poll) re-checks with the server. If access was
//     revoked while offline — removed, locked out, session shortened —
//     the person is signed out right away with a distinct "Access
//     denied" message, rather than the generic "session expired" one.

import React, { createContext, useContext, useEffect, useState, useRef } from 'react';
import { UserRole } from '@/lib/users';

export interface SessionUser {
  name: string;
  role: UserRole;
  email: string;
  isAdminAccount?: boolean;
  // Whether this identity has Personal-section access (admin's
  // adminPersonalAccess, or a general member's sectionAccess including
  // 'personal') — gates the Finance and Travel pages. Stored on the
  // SessionUser (persisted to localStorage, same as `role`) rather than
  // read live from the separately-loaded `permissions` state, since
  // `permissions` is NOT persisted and stays null through an offline cold
  // launch — this field must survive that the same way `role` already
  // does, or a Personal-access member would lose their Finance/Travel nav
  // visibility every time they open the app offline. Refreshed on every
  // successful `whoami` poll; set directly at login from the server's
  // response. Undefined only for sessions restored from a pre-upgrade
  // localStorage entry — treated as false (fail closed) by
  // hasPersonalAccess() below until the next successful whoami refresh.
  personalAccess?: boolean;
  /**
   * Investment Horizon access. Same lifecycle and same caveat as
   * `personalAccess`: persisted to localStorage, refreshed on every successful
   * whoami, and a UX signal only — the server re-checks on every request.
   */
  investmentsAccess?: boolean;
}

export interface UserPermissions {
  docAccess: 'view' | 'edit' | 'full';
  travelAiChat: boolean;
  sectionAccess: string[];
  adminPersonalAccess: boolean;
}

interface AuthContextType {
  user: SessionUser | null;
  permissions: UserPermissions | null;
  loading: boolean;
  signOut: () => Promise<void>;
  setAdminSession: (session: SessionUser) => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  permissions: null,
  loading: true,
  signOut: async () => {},
  setAdminSession: async () => {},
});

// Keeps the httpOnly session cookie (checked by middleware) in sync with
// the localStorage mirror (checked by client components for instant UI).
async function syncSessionCookie(action: 'logout') {
  try {
    await fetch('/api/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    });
  } catch {
    console.warn('Session cookie sync failed');
  }
}

const WHOAMI_CHECK_INTERVAL_MS = 60 * 1000; // routine check every 60 seconds while the app is open

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [permissions, setPermissions] = useState<UserPermissions | null>(null);
  const [loading, setLoading] = useState(true);
  const wasOfflineRef = useRef(false);

  // Registers the app-shell service worker (public/sw.js) — this is what
  // lets the app cold-launch with zero network at all (reopened from the
  // home screen while offline, or after the browser's HTTP cache was
  // cleared), so the localStorage-based session restore below actually
  // gets a chance to run. Does not affect which documents are viewable
  // offline — that's still entirely src/lib/offlineCache.ts's job.
  useEffect(() => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // Non-fatal — the app still works fully online without it, and
        // still keeps today's "already logged in, cache still warm from
        // the browser's own HTTP cache" offline behavior either way.
      });
    }
  }, []);

  useEffect(() => {
    // localStorage survives a full close/reopen (unlike sessionStorage),
    // which is what lets an already-logged-in member reopen the app while
    // offline and still see it as logged in, rather than being bounced to
    // a login screen they have no way to complete without a connection.
    const stored = localStorage.getItem('adminSession');
    if (stored) {
      try {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage isn't available during SSR, so the stored session is read and restored post-mount
        setUser(JSON.parse(stored));
      } catch {
        localStorage.removeItem('adminSession');
      }
    }
    wasOfflineRef.current = !navigator.onLine;
    setLoading(false);
  }, []);

  // Periodically confirms the session is still valid server-side — this is
  // what makes a per-member session duration expiring (or an admin
  // shortening it, or removing the member entirely) result in a clean
  // redirect back to the login screen, rather than the dashboard silently
  // staying open while every action underneath it starts failing.
  // It also refreshes the current user's permissions, so an admin changing
  // someone's access propagates to their UI within ~a minute automatically.
  useEffect(() => {
    if (!user) return;

    let cancelled = false;

    const checkSession = async () => {
      const cameBackOnline = wasOfflineRef.current && navigator.onLine;
      try {
        const res = await fetch('/api/auth/whoami');
        if (cancelled) return;
        if (!res.ok) {
          localStorage.removeItem('adminSession');
          // Distinct messaging specifically for "was offline with access
          // that got revoked in the meantime, caught the moment they're
          // back online" — different from a routine timeout, since the
          // person may have genuinely been using the app seconds ago.
          window.location.href = cameBackOnline ? '/?reason=denied' : '/?reason=expired';
          return;
        }
        const data = await res.json();
        if (data.permissions) setPermissions(data.permissions);
        // Refresh the persisted personalAccess flag on every successful
        // check, same cadence as the rest of `permissions` — this is what
        // lets a Finance/Travel restriction (or grant) applied by an admin
        // propagate within ~a minute, same as every other permission.
        if (data.user && typeof data.user.investmentsAccess === 'boolean') {
          setUser((prev) => {
            if (!prev || prev.investmentsAccess === data.user.investmentsAccess) return prev;
            const next = { ...prev, investmentsAccess: data.user.investmentsAccess };
            try { localStorage.setItem('adminSession', JSON.stringify(next)); } catch {}
            return next;
          });
        }
        if (data.user && typeof data.user.personalAccess === 'boolean') {
          setUser((prev) => {
            if (!prev) return prev;
            const next = { ...prev, personalAccess: data.user.personalAccess };
            localStorage.setItem('adminSession', JSON.stringify(next));
            return next;
          });
        }
        wasOfflineRef.current = false;
      } catch {
        // A network hiccup (including simply being offline) shouldn't log
        // anyone out — only an explicit "not valid" response does that.
        wasOfflineRef.current = !navigator.onLine;
      }
    };

    checkSession(); // catches an already-expired session as soon as the app loads
    const interval = setInterval(checkSession, WHOAMI_CHECK_INTERVAL_MS);

    // Re-checks IMMEDIATELY the moment connectivity returns, rather than
    // waiting for the next scheduled poll (up to 60s later) — this is
    // what makes revocation-while-offline get caught right away instead
    // of leaving a brief window where a revoked person still has access.
    const handleOnline = () => checkSession();
    const handleOffline = () => { wasOfflineRef.current = true; };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    // Also re-checks the moment this tab regains focus or becomes visible
    // again (switching back from another app/tab, unlocking the phone,
    // etc.) — this is what closes the gap where an admin action like
    // Force Logout or a permission change wouldn't be reflected until
    // either the next 60s poll or a manual page refresh.
    const handleFocusOrVisible = () => {
      if (document.visibilityState === 'visible') checkSession();
    };
    window.addEventListener('focus', handleFocusOrVisible);
    document.addEventListener('visibilitychange', handleFocusOrVisible);

    return () => {
      cancelled = true;
      clearInterval(interval);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('focus', handleFocusOrVisible);
      document.removeEventListener('visibilitychange', handleFocusOrVisible);
    };
  }, [user]);

  const signOut = async () => {
    localStorage.removeItem('adminSession');
    await syncSessionCookie('logout');
    setUser(null);
    setPermissions(null);
  };

  const setAdminSession = async (session: SessionUser) => {
    localStorage.setItem('adminSession', JSON.stringify(session));
    setUser(session);
    // No cookie sync needed here — verify-otp / admin-login already set the
    // definitive, complete cookie in their own server response moments ago.
    // Re-syncing it here was redundant AND risky: any field added to the
    // cookie later (email, loginAt, etc.) had to be manually threaded
    // through this parallel path too, or it would silently get dropped.
  };

  return (
    <AuthContext.Provider value={{ user, permissions, loading, signOut, setAdminSession }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}

// Client-side check for "does this signed-in identity have Personal-section
// access" — used to decide what to SHOW (nav items, page guards), not to
// enforce anything; the real enforcement is server-side
// (isPersonalAccessRequest() in authGuard.ts, checked by every relevant
// API route, and by proxy.ts's fast-path cookie check). Reads
// user.personalAccess specifically (NOT the separate `permissions` state)
// because that field is persisted to localStorage and therefore available
// immediately on an offline cold launch, exactly like `role` — `permissions`
// itself is fetched fresh on every mount and stays null until whoami
// succeeds, which never happens while offline. The hardcoded System Admin
// sentinel is always exempt, same as everywhere else in the app.
/**
 * Investment Horizon access, client-side.
 *
 * 🔴 Being an admin grants nothing here — unlike every other capability. The
 * System Admin sentinel is exempt (rule 4); everyone else needs an explicit
 * grant that only the System Admin can make.
 */
export function hasInvestmentsAccess(user: SessionUser | null): boolean {
  if (!user) return false;
  // 🔴 THE EMAIL CONDITION IS NOT OPTIONAL. The server's isSystemAdminRequest()
  // requires role + name "Admin" + an absent/`admin@local` email, and member
  // names are NOT reserved — so a real member named "Admin" with an admin role
  // satisfied the client check while failing the server's. They would have been
  // shown the page and then met a 403 from every route on it. Client and server
  // sentinel tests must state the SAME condition.
  const isSentinel =
    user.role === 'admin' && user.name === 'Admin' && (!user.email || user.email === 'admin@local');
  if (isSentinel) return true;
  return user.investmentsAccess === true;
}

export function hasPersonalAccess(user: SessionUser | null): boolean {
  if (!user) return false;
  const isSystemAdmin = user.name === 'Admin' && user.role === 'admin';
  if (isSystemAdmin) return true;
  return user.personalAccess === true;
}
