'use client';
// src/contexts/AuthContext.tsx
//
// Session state is driven entirely by our own OTP/admin login system
// (httpOnly cookie + sessionStorage mirror for client-side UI state).
// Firebase Auth is not used for sign-in — see /api/auth/verify-otp and
// /api/auth/session for the actual authentication logic.

import React, { createContext, useContext, useEffect, useState } from 'react';
import { UserRole } from '@/lib/users';

export interface SessionUser {
  name: string;
  role: UserRole;
  email: string;
  isAdminAccount?: boolean;
}

export interface UserPermissions {
  docAccess: 'view' | 'edit' | 'full';
  travelAiChat: boolean;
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
// the sessionStorage mirror (checked by client components for instant UI).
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

const WHOAMI_CHECK_INTERVAL_MS = 60 * 1000; // check every 60 seconds while the app is open

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [permissions, setPermissions] = useState<UserPermissions | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // sessionStorage survives tab refresh but not opening a brand-new tab —
    // matches the "Welcome back" switch-account UX in the login page.
    const stored = sessionStorage.getItem('adminSession');
    if (stored) {
      try {
        setUser(JSON.parse(stored));
      } catch {
        sessionStorage.removeItem('adminSession');
      }
    }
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
      try {
        const res = await fetch('/api/auth/whoami');
        if (cancelled) return;
        if (!res.ok) {
          sessionStorage.removeItem('adminSession');
          window.location.href = '/?reason=expired';
          return;
        }
        const data = await res.json();
        if (data.permissions) setPermissions(data.permissions);
      } catch {
        // A network hiccup shouldn't log anyone out — only an explicit
        // "not valid" response from the server does that.
      }
    };

    checkSession(); // catches an already-expired session as soon as the app loads
    const interval = setInterval(checkSession, WHOAMI_CHECK_INTERVAL_MS);
    return () => { cancelled = true; clearInterval(interval); };
  }, [user]);

  const signOut = async () => {
    sessionStorage.removeItem('adminSession');
    await syncSessionCookie('logout');
    setUser(null);
    setPermissions(null);
  };

  const setAdminSession = async (session: SessionUser) => {
    sessionStorage.setItem('adminSession', JSON.stringify(session));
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
