'use client';
// src/components/layout/AppShell.tsx

import { useAuth, hasPersonalAccess } from '@/contexts/AuthContext';
import { useVideoUpload } from '@/contexts/VideoUploadContext';
import { useRouter, usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { offlineSafeNavigate } from '@/lib/offlineSafeNavigate';

interface NavItem {
  path: string;
  label: string;
  icon: string;
  adminOnly: boolean;
  // Restricted to identities (admin or general member) with Personal-
  // section access — gates Finance and Travel. Independent of adminOnly:
  // Finance needs BOTH admin AND personal access; Travel needs only
  // personal access, regardless of role.
  requiresPersonal: boolean;
}

const NAV: NavItem[] = [
  { path: '/controller', label: 'Home', icon: '🏠', adminOnly: false, requiresPersonal: false },
  { path: '/finance', label: 'Finance', icon: '💰', adminOnly: true, requiresPersonal: true },
  { path: '/media-files', label: 'Media/Files', icon: '📁', adminOnly: false, requiresPersonal: false },
  { path: '/travel', label: 'Travel', icon: '✈️', adminOnly: false, requiresPersonal: true },
  { path: '/members', label: 'Members', icon: '👥', adminOnly: true, requiresPersonal: false },
];

export default function AppShell({ children }: { children: React.ReactNode }) {
  const { user, loading, signOut } = useAuth();
  const { uploads, dismissUpload, cancelUpload } = useVideoUpload();
  const router = useRouter();
  const pathname = usePathname();
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (!loading && !user) {
      offlineSafeNavigate(router, '/', { replace: true });
    }
  }, [user, loading, router]);

  const handleNav = (item: NavItem) => {
    setMenuOpen(false);
    if (item.adminOnly && user?.role !== 'admin') {
      toast.error('Finance access is restricted to Admin users.');
      return;
    }
    if (item.requiresPersonal && !hasPersonalAccess(user)) {
      toast.error('This page is restricted to Personal-access members.');
      return;
    }
    offlineSafeNavigate(router, item.path);
  };

  const handleSignOut = async () => {
    await signOut();
    toast.success('Signed out successfully.');
    offlineSafeNavigate(router, '/');
  };

  if (loading || !user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-navy-700">
        <div className="text-white font-display text-lg animate-pulse">Loading…</div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F7F8FA] flex flex-col">
      {/* Top Header */}
      <header className="bg-navy-700 text-white shadow-lg sticky top-0 z-40">
        <div className="max-w-6xl mx-auto px-4 h-16 flex items-center justify-between">
          {/* Logo */}
          <div className="flex items-center gap-2">
            <span className="text-2xl">🏠</span>
            <span className="font-display font-bold text-lg hidden sm:block">
              Dutta Dashboard
            </span>
          </div>

          {/* Welcome */}
          <div className="flex-1 text-center">
            <span className="font-body text-sm text-blue-200">
              Welcome,{' '}
              <span className="text-gold-400 font-semibold font-display">
                {user.name}
              </span>{' '}
              👋
            </span>
          </div>

          {/* Desktop Nav */}
          <nav className="hidden md:flex items-center gap-1">
            {NAV.filter((item) => (!item.adminOnly || user.role === 'admin') && (!item.requiresPersonal || hasPersonalAccess(user))).map((item) => {
              const active = pathname === item.path;
              return (
                <button
                  key={item.path}
                  onClick={() => handleNav(item)}
                  title={item.label}
                  className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-medium font-body transition-all
                    ${active ? 'bg-gold-400 text-navy-900' : 'text-blue-100 hover:bg-navy-500 cursor-pointer'}
                  `}
                >
                  <span>{item.icon}</span>
                  <span>{item.label}</span>
                </button>
              );
            })}
            <button
              onClick={handleSignOut}
              className="ml-2 px-3 py-2 rounded-lg text-sm font-medium font-body text-red-300 hover:bg-red-900/30 transition-all"
            >
              Sign out
            </button>
          </nav>

          {/* Mobile hamburger */}
          <button
            onClick={() => setMenuOpen(!menuOpen)}
            className="md:hidden text-white text-2xl leading-none p-1"
            aria-label="Toggle menu"
          >
            {menuOpen ? '✕' : '☰'}
          </button>
        </div>

        {/* Mobile dropdown menu */}
        {menuOpen && (
          <div className="md:hidden bg-navy-900 border-t border-navy-500 px-4 py-3 space-y-1">
            {NAV.filter((item) => (!item.adminOnly || user.role === 'admin') && (!item.requiresPersonal || hasPersonalAccess(user))).map((item) => {
              const active = pathname === item.path;
              return (
                <button
                  key={item.path}
                  onClick={() => handleNav(item)}
                  className={`w-full flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-body
                    ${active ? 'bg-gold-400 text-navy-900 font-semibold' : 'text-blue-100 hover:bg-navy-700'}
                  `}
                >
                  <span className="text-lg">{item.icon}</span>
                  <span>{item.label}</span>
                  {active && <span className="ml-auto text-xs">●</span>}
                </button>
              );
            })}
            <button
              onClick={handleSignOut}
              className="w-full flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-body text-red-400 hover:bg-red-900/20"
            >
              <span>🚪</span>
              <span>Sign out</span>
            </button>
          </div>
        )}
      </header>

      {/* Page Content */}
      <main className="flex-1 max-w-6xl w-full mx-auto px-4 py-6 fade-in">
        {children}
      </main>

      {/* Mobile Bottom Tab Bar */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 bg-white border-t border-gray-200 z-40 safe-area-bottom">
        <div className="flex">
          {NAV.filter((item) => (!item.adminOnly || user.role === 'admin') && (!item.requiresPersonal || hasPersonalAccess(user))).map((item) => {
            const active = pathname === item.path;
            return (
              <button
                key={item.path}
                onClick={() => handleNav(item)}
                className={`flex-1 flex flex-col items-center py-2 pt-2.5 text-xs font-body transition-colors
                  ${active ? 'text-navy-700' : 'text-gray-500'}
                `}
              >
                <span className="text-xl leading-tight">{item.icon}</span>
                <span className="mt-0.5 font-medium">{item.label}</span>
                {active && (
                  <span className="w-1 h-1 rounded-full bg-gold-400 mt-0.5" />
                )}
              </button>
            );
          })}
        </div>
      </nav>

      {/* Persistent chunked-upload indicator (photos + video) — stays visible across page
          navigation since it lives in the app shell, not a specific page.
          Hidden specifically on /media-files, since that page shows its own
          inline progress bar in the classic original spot instead — this
          avoids showing the same upload's progress twice at once.
          Only disappears if the browser tab is fully closed. */}
      {uploads.length > 0 && pathname !== '/media-files' && (
        <div className="fixed bottom-16 md:bottom-4 right-4 z-50 space-y-2 w-72">
          {uploads.map((u) => (
            <div key={u.id} className="bg-white rounded-xl shadow-lg border border-gray-200 p-3">
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-xs font-semibold font-body text-navy-700 truncate flex-1 mr-2">
                  📤 {u.fileName}
                </span>
                {(u.status === 'done' || u.status === 'error') ? (
                  <button onClick={() => dismissUpload(u.id)} className="text-gray-400 hover:text-gray-600 text-xs">✕</button>
                ) : (
                  <button onClick={() => cancelUpload(u.id)} className="text-red-400 hover:text-red-600 text-xs">Cancel</button>
                )}
              </div>
              {u.status === 'error' ? (
                <p className="text-xs text-red-500 font-body">{u.errorMessage}</p>
              ) : u.status === 'done' ? (
                <p className="text-xs text-emerald-600 font-body">✓ Upload complete</p>
              ) : (
                <>
                  <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden mb-1">
                    <div
                      className="h-full bg-navy-700 rounded-full transition-all"
                      style={{ width: `${u.percent}%` }}
                    />
                  </div>
                  <p className="text-xs text-gray-400 font-body">
                    {u.status === 'finalizing' ? 'Finalizing…' : `${u.percent}%`}
                    {u.showBackgroundNotice && u.status === 'uploading' && ' · we\'ll email you when done'}
                  </p>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
