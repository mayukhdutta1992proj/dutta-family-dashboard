'use client';
// src/app/page.tsx — Login Page

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import toast from 'react-hot-toast';

type LoginTab = 'otp' | 'admin';
type OtpStep = 'email' | 'code';

const OTP_LOCK_KEY = 'otp_lock_until';

export default function LoginPage() {
  const router = useRouter();

  // Shows a friendly message when redirected here because a session
  // expired or was revoked mid-use, rather than leaving the person
  // wondering why they're suddenly looking at the login screen again.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const reason = params.get('reason');
    if (reason === 'expired') {
      toast('Your session has ended. Please log in again.', { icon: '⏱️' });
    } else if (reason === 'unauthenticated') {
      toast('Please log in to continue.', { icon: '🔒' });
    }
    if (reason) {
      // Clean the URL so refreshing the page doesn't re-show the toast
      window.history.replaceState({}, '', '/');
    }
  }, []);
  const { user, loading, setAdminSession, signOut } = useAuth();
  const [tab, setTab] = useState<LoginTab>('otp');
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  // OTP flow
  const [email, setEmail] = useState('');
  const [otpStep, setOtpStep] = useState<OtpStep>('email');
  const [otpCode, setOtpCode] = useState('');
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const [lockCountdown, setLockCountdown] = useState(0);

  // Admin flow
  const [adminUser, setAdminUser] = useState('');
  const [adminPass, setAdminPass] = useState('');
  const [adminLoading, setAdminLoading] = useState(false);
  const [showPass, setShowPass] = useState(false);

  const [errors, setErrors] = useState<Record<string, string>>({});

  const handleSwitchAccount = async () => {
    setSigningOut(true);
    await signOut();
    setSwitchingAccount(true);
    setSigningOut(false);
  };

  // Lock countdown timer
  useEffect(() => {
    if (!lockedUntil) return;
    const interval = setInterval(() => {
      const remaining = Math.ceil((lockedUntil - Date.now()) / 1000);
      if (remaining <= 0) {
        setLockedUntil(null);
        setLockCountdown(0);
        localStorage.removeItem(OTP_LOCK_KEY);
        clearInterval(interval);
      } else {
        setLockCountdown(remaining);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [lockedUntil]);

  // Check existing lock on mount
  useEffect(() => {
    const lockUntil = localStorage.getItem(OTP_LOCK_KEY);
    if (lockUntil) {
      const until = parseInt(lockUntil, 10);
      if (until > Date.now()) setLockedUntil(until);
      else localStorage.removeItem(OTP_LOCK_KEY);
    }
  }, []);

  const validateEmail = (e: string) => {
    if (!e) return 'Please enter your email address.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return 'Please enter a valid email address.';
    // Membership is checked server-side against Firestore (source of truth,
    // manageable live from the Members page) — no stale client-side list here.
    return '';
  };

  const sendOTP = async () => {
    const normalisedEmail = email.trim().toLowerCase();
    const err = validateEmail(normalisedEmail);
    if (err) { setErrors({ email: err }); return; }
    setErrors({});
    if (lockedUntil && lockedUntil > Date.now()) {
      toast.error(`Account locked. Try again in ${lockCountdown}s.`); return;
    }
    setSending(true);
    try {
      const res = await fetch('/api/auth/send-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: normalisedEmail }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to send code. Please try again.');
        return;
      }
      setOtpCode('');
      setOtpStep('code');
      toast.success(`Code sent to ${normalisedEmail}`);
    } catch {
      toast.error('Failed to send code. Check your internet connection and try again.');
    } finally {
      setSending(false);
    }
  };

  const verifyOTP = async () => {
    const normalisedEmail = email.trim().toLowerCase();
    if (!otpCode.trim() || otpCode.trim().length !== 6) {
      setErrors({ otp: 'Please enter the 6-digit code.' }); return;
    }
    setErrors({});
    setVerifying(true);
    try {
      const res = await fetch('/api/auth/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: normalisedEmail, code: otpCode.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.lockedUntil) {
          setLockedUntil(data.lockedUntil);
          localStorage.setItem(OTP_LOCK_KEY, data.lockedUntil.toString());
          setOtpStep('email');
        }
        setErrors({ otp: data.error });
        toast.error(data.error || 'Incorrect code.');
        return;
      }
      // Populate client-side session state, then hard-redirect
      await setAdminSession({ name: data.user.name, role: data.user.role, email: data.user.email });
      window.location.href = '/controller';
    } catch {
      toast.error('Something went wrong. Please try again.');
    } finally {
      setVerifying(false);
    }
  };

  const handleAdminLogin = async () => {
    const errs: Record<string, string> = {};
    if (!adminUser.trim()) errs.adminUser = 'Username is required.';
    if (!adminPass.trim()) errs.adminPass = 'Password is required.';
    if (Object.keys(errs).length) { setErrors(errs); return; }
    setErrors({});
    setAdminLoading(true);

    try {
      const res = await fetch('/api/auth/admin-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: adminUser, password: adminPass }),
      });
      const data = await res.json();

      if (!res.ok) {
        setErrors({ adminAuth: data.error || 'Invalid username or password.' });
        toast.error(data.error || 'Invalid username or password.');
        return;
      }

      // Populate client-side session state (cookies already set by the route above), then hard-redirect
      await setAdminSession({ name: data.user.name, role: data.user.role, email: data.user.email, isAdminAccount: true });
      window.location.href = '/controller';
    } catch {
      toast.error('Could not reach the server. Please check your connection and try again.');
    } finally {
      setAdminLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: '#1A2B4A' }}>
        <div className="text-white text-xl animate-pulse" style={{ fontFamily: 'Sora, sans-serif' }}>
          Loading…
        </div>
      </div>
    );
  }

  // A session already exists — don't silently redirect into it (a shared
  // family device could otherwise leave the wrong person logged in).
  // Show a clear choice instead.
  if (user && !switchingAccount) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center p-4"
        style={{ background: 'linear-gradient(135deg, #0F1A2E 0%, #1A2B4A 50%, #2D4A7A 100%)' }}>
        <div className="mb-8 text-center fade-in">
          <div className="text-5xl mb-3">🏠</div>
          <h1 className="text-white font-display text-3xl font-bold tracking-tight">
            Dutta Family Dashboard
          </h1>
        </div>
        <div className="w-full max-w-md bg-white rounded-2xl shadow-2xl overflow-hidden fade-in p-8 text-center space-y-5">
          <div className="text-4xl">👋</div>
          <div>
            <h2 className="font-display text-xl font-bold text-navy-700">Welcome back, {user.name}!</h2>
            <p className="text-gray-500 text-sm font-body mt-1">
              You're already signed in on this device.
            </p>
          </div>
          <button
            onClick={() => router.replace('/controller')}
            className="w-full py-3.5 rounded-xl font-semibold font-body text-white transition-all"
            style={{ background: '#1A2B4A' }}
          >
            Continue as {user.name} →
          </button>
          <button
            onClick={handleSwitchAccount}
            disabled={signingOut}
            className="w-full py-3 rounded-xl font-semibold font-body text-navy-700 border border-gray-200 hover:bg-gray-50 transition-all disabled:opacity-50"
          >
            {signingOut ? 'Signing out…' : 'Not you? Sign out & switch account'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col items-center justify-center p-4"
      style={{ background: 'linear-gradient(135deg, #0F1A2E 0%, #1A2B4A 50%, #2D4A7A 100%)' }}>

      {/* Brand */}
      <div className="mb-8 text-center fade-in">
        <div className="text-5xl mb-3">🏠</div>
        <h1 className="text-white font-display text-3xl font-bold tracking-tight">
          Dutta Family Dashboard
        </h1>
        <p className="text-blue-300 text-sm mt-1 font-body">
          Private family portal — authorised members only
        </p>
      </div>

      {/* Card */}
      <div className="w-full max-w-md bg-white rounded-2xl shadow-2xl overflow-hidden fade-in">
        {/* Tabs */}
        <div className="flex border-b border-gray-100">
          {(['otp', 'admin'] as LoginTab[]).map((t) => (
            <button
              key={t}
              onClick={() => { setTab(t); setErrors({}); setOtpStep('email'); setAdminUser(''); setAdminPass(''); setShowPass(false); }}
              className={`flex-1 py-4 text-sm font-semibold font-body transition-colors
                ${tab === t
                  ? 'text-navy-700 border-b-2 border-gold-400 bg-yellow-50'
                  : 'text-gray-400 hover:text-gray-600'
                }`}
            >
              {t === 'otp' ? '📧 Login with Email Code' : '🔐 Admin Login'}
            </button>
          ))}
        </div>

        <div className="p-8">
          {/* OTP Tab */}
          {tab === 'otp' && (
            <div className="space-y-5">
              {otpStep === 'email' ? (
                <>
                  <div>
                    <h2 className="font-display text-xl font-bold text-navy-700 mb-1">Welcome back</h2>
                    <p className="text-gray-500 text-sm font-body">
                      Enter your registered Gmail. We'll send a 6-digit login code.
                    </p>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1.5 font-body">
                      Gmail Address
                    </label>
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => { setEmail(e.target.value); setErrors({}); }}
                      onKeyDown={(e) => e.key === 'Enter' && sendOTP()}
                      placeholder="your@gmail.com"
                      disabled={!!lockedUntil}
                      className={`w-full px-4 py-3 rounded-xl border text-sm font-body outline-none transition-all
                        ${errors.email ? 'border-red-400 bg-red-50' : 'border-gray-200 focus:border-blue-400 focus:ring-2 focus:ring-blue-100'}
                        ${lockedUntil ? 'bg-gray-100 cursor-not-allowed' : ''}`}
                    />
                    {errors.email && <p className="text-red-500 text-xs mt-1.5">⚠️ {errors.email}</p>}
                  </div>
                  {lockedUntil && (
                    <div className="bg-red-50 border border-red-200 rounded-xl p-3 text-sm text-red-600 font-body">
                      🔒 Too many attempts. Try again in <strong>{lockCountdown}s</strong>
                    </div>
                  )}
                  <button onClick={sendOTP} disabled={sending || !!lockedUntil}
                    className="w-full py-3.5 rounded-xl font-semibold font-body text-white transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                    style={{ background: '#1A2B4A' }}>
                    {sending ? 'Sending…' : 'Send Code →'}
                  </button>
                </>
              ) : (
                <div className="space-y-4">
                  <div className="text-center">
                    <div className="text-4xl mb-2">📬</div>
                    <h2 className="font-display text-xl font-bold text-navy-700">Enter your code</h2>
                    <p className="text-gray-500 text-sm font-body leading-relaxed mt-1">
                      A 6-digit code was sent to <strong>{email}</strong>
                    </p>
                  </div>
                  <div>
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      value={otpCode}
                      onChange={(e) => { setOtpCode(e.target.value.replace(/\D/g, '')); setErrors({}); }}
                      onKeyDown={(e) => e.key === 'Enter' && verifyOTP()}
                      placeholder="123456"
                      autoFocus
                      className={`w-full px-4 py-3 rounded-xl border text-center text-2xl tracking-[0.5em] font-body outline-none transition-all
                        ${errors.otp ? 'border-red-400 bg-red-50' : 'border-gray-200 focus:border-blue-400 focus:ring-2 focus:ring-blue-100'}`}
                    />
                    {errors.otp && <p className="text-red-500 text-xs mt-1.5 text-center">⚠️ {errors.otp}</p>}
                  </div>
                  <button onClick={verifyOTP} disabled={verifying || otpCode.length !== 6}
                    className="w-full py-3.5 rounded-xl font-semibold font-body text-white transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                    style={{ background: '#1A2B4A' }}>
                    {verifying ? 'Verifying…' : 'Verify & Login →'}
                  </button>
                  <p className="text-xs text-gray-400 font-body text-center">
                    Didn't receive it?{' '}
                    <button onClick={sendOTP} disabled={sending}
                      className="text-blue-500 underline hover:text-blue-700 disabled:opacity-50">
                      Resend code
                    </button>
                    {' · '}
                    <button onClick={() => { setOtpStep('email'); setOtpCode(''); setErrors({}); }}
                      className="text-blue-500 underline hover:text-blue-700">
                      Change email
                    </button>
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Admin Tab */}
          {tab === 'admin' && (
            <div className="space-y-5">
              <div>
                <h2 className="font-display text-xl font-bold text-navy-700 mb-1">Admin Access</h2>
                <p className="text-gray-500 text-sm font-body">Enter your admin credentials.</p>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5 font-body">Username</label>
                <input type="text" value={adminUser}
                  onChange={(e) => { setAdminUser(e.target.value); setErrors({}); }}
                  placeholder="Admin"
                  autoComplete="off"
                  className={`w-full px-4 py-3 rounded-xl border text-sm font-body outline-none transition-all
                    ${errors.adminUser ? 'border-red-400 bg-red-50' : 'border-gray-200 focus:border-blue-400 focus:ring-2 focus:ring-blue-100'}`}
                />
                {errors.adminUser && <p className="text-red-500 text-xs mt-1.5">⚠️ {errors.adminUser}</p>}
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5 font-body">Password</label>
                <div className="relative">
                  <input type={showPass ? 'text' : 'password'} value={adminPass}
                    onChange={(e) => { setAdminPass(e.target.value); setErrors({}); }}
                    onKeyDown={(e) => e.key === 'Enter' && handleAdminLogin()}
                    placeholder="••••••••"
                    autoComplete="new-password"
                    className={`w-full px-4 py-3 pr-10 rounded-xl border text-sm font-body outline-none transition-all
                      ${errors.adminPass || errors.adminAuth ? 'border-red-400 bg-red-50' : 'border-gray-200 focus:border-blue-400 focus:ring-2 focus:ring-blue-100'}`}
                  />
                  <button type="button" onClick={() => setShowPass(!showPass)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 text-sm">
                    {showPass ? '🙈' : '👁️'}
                  </button>
                </div>
                {(errors.adminPass || errors.adminAuth) && (
                  <p className="text-red-500 text-xs mt-1.5">⚠️ {errors.adminPass || errors.adminAuth}</p>
                )}
              </div>
              <button onClick={handleAdminLogin} disabled={adminLoading}
                className="w-full py-3.5 rounded-xl font-semibold font-body text-white transition-all disabled:opacity-50"
                style={{ background: '#1A2B4A' }}>
                {adminLoading ? 'Verifying…' : 'Login as Admin →'}
              </button>
            </div>
          )}
        </div>
      </div>

      <p className="text-blue-300 text-xs mt-6 text-center font-body">
        🔒 Restricted access — Dutta Family only
      </p>
    </div>
  );
}
