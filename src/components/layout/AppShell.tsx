'use client';
// src/components/layout/AppShell.tsx

import { useAuth } from '@/contexts/AuthContext';
import { useRouter, usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';

interface NavItem {
  path: string;
  label: string;
  icon: string;
  adminOnly: boolean;
}

const NAV: NavItem[] = [
  { path: '/controller', label: 'Home', icon: '🏠', adminOnly: false },
  { path: '/finance', label: 'Finance', icon: '💰', adminOnly: true },
  { path: '/family', label: 'Family', icon: '👨‍👩‍👧', adminOnly: false },
  { path: '/travel', label: 'Travel', icon: '✈️', adminOnly: false },
  { path: '/members', label: 'Members', icon: '👥', adminOnly: true },
];

export default function AppShell({ children }: { children: React.ReactNode }) {
  const { user, loading, signOut } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (!loading && !user) {
      router.replace('/');
    }
  }, [user, loading, router]);

  const handleNav = (item: NavItem) => {
    setMenuOpen(false);
    if (item.adminOnly && user?.role !== 'admin') {
      toast.error('Finance access is restricted to Admin users.');
      return;
    }
    router.push(item.path);
  };

  const handleSignOut = async () => {
    await signOut();
    toast.success('Signed out successfully.');
    router.replace('/');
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
            {NAV.filter((item) => !item.adminOnly || user.role === 'admin').map((item) => {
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
            {NAV.filter((item) => !item.adminOnly || user.role === 'admin').map((item) => {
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
          {NAV.filter((item) => !item.adminOnly || user.role === 'admin').map((item) => {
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
    </div>
  );
}
