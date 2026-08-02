'use client';
// src/app/controller/page.tsx

import AppShell from '@/components/layout/AppShell';
import { useAuth } from '@/contexts/AuthContext';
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
    color: 'bg-gold-500',
    hoverColor: 'hover:bg-gold-600',
    borderColor: 'border-gold-200',
  },
];

export default function ControllerPage() {
  const { user, permissions } = useAuth();
  const router = useRouter();
  const canViewPersonal = user?.role === 'admin' || (permissions?.sectionAccess || []).includes('personal');

  const handleCardClick = (card: DashCard) => {
    if (card.adminOnly && user?.role !== 'admin') {
      toast.error('Finance access is restricted to Admin users.');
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
            <span className="text-sm font-body text-gold-500 font-medium">
              {user?.role === 'admin' ? '🛡️ Admin Access' : '👤 Family Member'}
            </span>
          </div>
        </div>

        {/* Cards grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {CARDS.filter((card) => !card.adminOnly || user?.role === 'admin').map((card, i) => {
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
            const visibleCount = 2 + (user?.role === 'admin' ? 1 : 0) + (canViewPersonal ? 1 : 0);
            return visibleCount >= 4 ? 'md:grid-cols-4' : visibleCount === 3 ? 'md:grid-cols-3' : 'md:grid-cols-2';
          })()}`}>
          {[
            // Only shown to members with Personal access — this reveals a
            // count of who's in the family, which is more than an Others-
            // only member is meant to see.
            ...(canViewPersonal ? [{ label: 'Family Members', value: '4', icon: '👨‍👩‍👧' }] : []),
            ...(user?.role === 'admin' ? [{ label: 'Budget Rule', value: '50/30/20', icon: '📊' }] : []),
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
