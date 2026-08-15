'use client';
// src/app/controller/page.tsx

import AppShell from '@/components/layout/AppShell';
import { useAuth, hasPersonalAccess } from '@/contexts/AuthContext';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, Suspense } from 'react';
import toast from 'react-hot-toast';
import { offlineSafeNavigate } from '@/lib/offlineSafeNavigate';

// DEF-002 FIX: Must be in its own component wrapped in Suspense
// because useSearchParams() requires a Suspense boundary in Next.js 14
function RedirectToastHandler() {
  const searchParams = useSearchParams();
  useEffect(() => {
    const reason = searchParams.get('reason');
    if (reason === 'unauthorized') {
      toast.error('Access denied. This section is restricted to Admin users.');
    } else if (reason === 'unauthenticated') {
      toast.error('Please log in to continue.');
    }
  }, [searchParams]);
  return null;
}

interface DashCard {
  path: string;
  icon: string;
  title: string;
  desc: string;
  adminOnly: boolean;
  // Restricted to identities (admin or general member) with Personal-
  // section access — gates the Finance and Travel cards, matching
  // AppShell.tsx's NAV filtering and the server-side enforcement in
  // proxy.ts/isPersonalAccessRequest(). See PROJECT_MEMORY.md §13.
  requiresPersonal: boolean;
  color: string;
  hoverColor: string;
  borderColor: string;
}

const CARDS: DashCard[] = [
  {
    path: '/controller',
    icon: '🏠',
    title: 'Home',
    desc: 'Your family dashboard hub',
    adminOnly: false,
    requiresPersonal: false,
    color: 'bg-navy-700',
    hoverColor: 'hover:bg-navy-900',
    borderColor: 'border-navy-200',
  },
  {
    path: '/finance',
    icon: '💰',
    title: 'Finance',
    desc: '50/30/20 budget tracker & health status',
    adminOnly: true,
    requiresPersonal: true,
    color: 'bg-emerald-600',
    hoverColor: 'hover:bg-emerald-700',
    borderColor: 'border-emerald-200',
  },
  {
    path: '/media-files',
    icon: '📁',
    title: 'Media/Files',
    desc: 'Documents, photos, videos & appointments',
    adminOnly: false,
    requiresPersonal: false,
    color: 'bg-purple-600',
    hoverColor: 'hover:bg-purple-700',
    borderColor: 'border-purple-200',
  },
  {
    path: '/travel',
    icon: '✈️',
    title: 'Travel',
    desc: 'Plan trips based on your savings budget',
    adminOnly: false,
    requiresPersonal: true,
    color: 'bg-sky-600',
    hoverColor: 'hover:bg-sky-700',
    borderColor: 'border-sky-200',
  },
  {
    path: '/members',
    icon: '👥',
    title: 'Members',
    desc: 'Add or remove who can access this dashboard',
    adminOnly: true,
    requiresPersonal: false,
    color: 'bg-gold-500',
    hoverColor: 'hover:bg-gold-600',
    borderColor: 'border-gold-200',
  },
];

export default function ControllerPage() {
  const { user } = useAuth();
  const router = useRouter();

  const handleCardClick = (card: DashCard) => {
    if (card.adminOnly && user?.role !== 'admin') {
      toast.error('Finance access is restricted to Admin users.');
      return;
    }
    if (card.requiresPersonal && !hasPersonalAccess(user)) {
      toast.error('This page is restricted to Personal-access members.');
      return;
    }
    if (card.path !== '/controller') {
      offlineSafeNavigate(router, card.path);
    }
  };

  const greeting = () => {
    const hour = new Date().getHours();
    if (hour < 12) return 'Good morning';
    if (hour < 17) return 'Good afternoon';
    return 'Good evening';
  };

  return (
    <AppShell>
      {/* DEF-002 FIX: Suspense boundary required for useSearchParams in Next.js 14 */}
      <Suspense fallback={null}>
        <RedirectToastHandler />
      </Suspense>
      <div className="pb-20 md:pb-0">
        {/* Hero welcome */}
        <div className="mb-8 fade-in">
          <h1 className="font-display text-3xl md:text-4xl font-bold text-navy-700">
            {greeting()}, {user?.name}! 👋
          </h1>
          <p className="text-gray-500 font-body mt-1">
            Here&apos;s everything your family needs in one place.
          </p>
          <div className="mt-3 inline-flex items-center gap-2 bg-gold-100 border border-gold-400/30 px-4 py-1.5 rounded-full">
            {/* Same rule as the "Family Members" stat tile below: any UI
              * surface that implies family-membership framing must gate on
              * hasPersonalAccess(user), not a bare role check. See
              * PROJECT_MEMORY.md §13. */}
            <span className="text-sm font-body text-gold-500 font-medium">
              {user?.role === 'admin'
                ? (hasPersonalAccess(user) ? '🛡️ Admin Access' : '🛡️ Admin')
                : (hasPersonalAccess(user) ? '👤 Family Member' : '👤 Member')}
            </span>
          </div>
        </div>

        {/* Cards grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {CARDS.filter((card) => (!card.adminOnly || user?.role === 'admin') && (!card.requiresPersonal || hasPersonalAccess(user))).map((card, i) => {
            return (
              <button
                key={card.path}
                onClick={() => handleCardClick(card)}
                disabled={card.path === '/controller'}
                style={{ animationDelay: `${i * 80}ms` }}
                className={`fade-in relative rounded-2xl p-6 text-left shadow-card transition-all duration-200 group
                  ${card.path === '/controller'
                    ? 'bg-navy-700/10 border border-navy-200 cursor-default ring-2 ring-navy-300'
                    : `bg-white border ${card.borderColor} cursor-pointer hover:shadow-card-hover hover:-translate-y-1`
                  }
                `}
              >
                {card.path === '/controller' && (
                  <div className="absolute top-3 right-3 bg-navy-100 text-navy-500 text-xs px-2 py-0.5 rounded-full font-body">
                    Current
                  </div>
                )}
                <div className="text-4xl mb-3">{card.icon}</div>
                <h3 className="font-display font-bold text-lg text-navy-700 mb-1">
                  {card.title}
                </h3>
                <p className="text-gray-500 text-sm font-body leading-snug">
                  {card.desc}
                </p>
                {card.path !== '/controller' && (
                  <div className="mt-4 text-navy-500 text-xs font-semibold font-body group-hover:text-navy-700 transition-colors">
                    Open →
                  </div>
                )}
              </button>
            );
          })}
        </div>

        {/* Quick info bar */}
        <div className={`mt-8 grid grid-cols-2 gap-3
          ${(() => {
            const visibleCount = 2 + (user?.role === 'admin' ? 1 : 0) + (hasPersonalAccess(user) ? 1 : 0);
            return visibleCount >= 4 ? 'md:grid-cols-4' : visibleCount === 3 ? 'md:grid-cols-3' : 'md:grid-cols-2';
          })()}`}>
          {[
            // Only shown to Personal-access identities — this reveals a
            // count of who's in the family, which is more than an Others-
            // only member is meant to see. Uses the same rule as
            // Finance/Travel (see PROJECT_MEMORY.md §13), not a bare
            // role check.
            ...(hasPersonalAccess(user) ? [{ label: 'Family Members', value: '4', icon: '👨‍👩‍👧' }] : []),
            ...(user?.role === 'admin' && hasPersonalAccess(user) ? [{ label: 'Budget Rule', value: '50/30/20', icon: '📊' }] : []),
            { label: 'Doc Storage', value: 'Google Drive', icon: '☁️' },
            { label: 'Your Role', value: user?.role === 'admin' ? 'Admin' : 'Member', icon: '🛡️' },
          ].map((stat) => (
            <div
              key={stat.label}
              className="bg-white rounded-xl p-4 shadow-card border border-gray-100"
            >
              <div className="text-xl mb-1">{stat.icon}</div>
              <div className="font-display font-bold text-navy-700 text-lg">
                {stat.value}
              </div>
              <div className="text-gray-400 text-xs font-body">{stat.label}</div>
            </div>
          ))}
        </div>
      </div>
    </AppShell>
  );
}
