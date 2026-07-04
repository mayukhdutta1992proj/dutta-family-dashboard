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

interface AuthContextType {
  user: SessionUser | null;
  loading: boolean;
  signOut: () => Promise<void>;
  setAdminSession: (session: SessionUser) => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  loading: true,
  signOut: async () => {},
  setAdminSession: async () => {},
});

// Keeps the httpOnly session cookie (checked by middleware) in sync with
// the sessionStorage mirror (checked by client components for instant UI).
async function syncSessionCookie(action: 'login' | 'logout', role?: string, name?: string) {
  try {
    await fetch('/api/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, role, name }),
    });
  } catch {
    console.warn('Session cookie sync failed');
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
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

  const signOut = async () => {
    sessionStorage.removeItem('adminSession');
    await syncSessionCookie('logout');
    setUser(null);
  };

  const setAdminSession = async (session: SessionUser) => {
    sessionStorage.setItem('adminSession', JSON.stringify(session));
    setUser(session);
    await syncSessionCookie('login', session.role, session.name);
  };

  return (
    <AuthContext.Provider value={{ user, loading, signOut, setAdminSession }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
