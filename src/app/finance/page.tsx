'use client';
// src/app/finance/page.tsx
// DEF-002 FIX: Dual-layer route guard (server middleware + client-side)
// DEF-004 FIX: Savings card shows contextual warning when savings = ₹0

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import AppShell from '@/components/layout/AppShell';
import { useAuth, hasPersonalAccess, hasInvestmentsAccess } from '@/contexts/AuthContext';
import { saveFinanceData, getFinanceData, FinanceData } from '@/lib/firestore';
import { offlineSafeNavigate } from '@/lib/offlineSafeNavigate';
import toast from 'react-hot-toast';

const MONTHS = [
  'January','February','March','April','May','June',
  'July','August','September','October','November','December',
];

const NOW = new Date();

// ── Status logic: based purely on savings % of income
type HealthStatus = 'GOOD' | 'OK' | 'AT RISK';

function computeStatus(savingsPct: number): HealthStatus {
  if (savingsPct > 30) return 'GOOD';
  if (savingsPct > 15) return 'OK';
  return 'AT RISK';
}

function inrFmt(n: number) {
  return '₹' + Math.round(Math.max(0, n)).toLocaleString('en-IN');
}

export default function FinancePage() {
  const { user, loading } = useAuth();
  const router = useRouter();

  const [viewMonth, setViewMonth] = useState(NOW.getMonth());
  const [viewYear, setViewYear]   = useState(NOW.getFullYear());
  const [income, setIncome]       = useState('');
  const [needsPct, setNeedsPct]   = useState(0);
  const [wantsPct, setWantsPct]   = useState(0);
  const [saving, setSaving]       = useState(false);
  const [saveHint, setSaveHint]   = useState('Enter your monthly net income and click Save.');
  const [hintOk, setHintOk]       = useState(false);
  const [liveTime, setLiveTime]   = useState('');
  const [dataLoaded, setDataLoaded] = useState(false);

  // DEF-002 FIX: Client-side route guard
  // Extended to also require Personal-section access — Finance is
  // restricted to Personal-access admins, not just "any admin" (a
  // Non-Personal admin gets every other admin privilege, but not this).
  // Only acts once `loading` is false and `user` is definitively known —
  // never redirects on a still-pending/offline check, since `user`
  // (including its persisted personalAccess field) is restored from
  // localStorage synchronously on mount, with no network dependency.
  useEffect(() => {
    if (!loading && !user) {
      toast.error('Please log in to continue.');
      offlineSafeNavigate(router, '/', { replace: true });
      return;
    }
    if (!loading && user && user.role !== 'admin') {
      toast.error('You do not have permission to view the Finance page.');
      offlineSafeNavigate(router, '/controller?reason=unauthorized', { replace: true });
      return;
    }
    if (!loading && user && !hasPersonalAccess(user)) {
      toast.error('This page is restricted to Personal-access members.');
      offlineSafeNavigate(router, '/controller?reason=restricted', { replace: true });
    }
  }, [user, loading, router]);

  // Live clock
  useEffect(() => {
    const tick = () => {
      const n = new Date();
      setLiveTime(
        n.toLocaleDateString('en-IN', { weekday:'short', day:'2-digit', month:'short', year:'numeric' }) +
        ' · ' +
        n.toLocaleTimeString('en-IN', { hour:'2-digit', minute:'2-digit', second:'2-digit' })
      );
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);

  // Load finance data ONCE per month/year selection — not continuously
  // polled, since this page is single-admin-edited and polling was
  // overwriting the sliders mid-drag with the last saved value.
  useEffect(() => {
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- resets the loading flag before an in-flight fetch for the newly selected month/year
    setDataLoaded(false);
    getFinanceData(viewMonth, viewYear).then((data) => {
      if (cancelled) return;
      if (data) {
        setIncome(data.monthlyIncome ? String(data.monthlyIncome) : '');
        setNeedsPct(data.needsSpent ?? 0);
        setWantsPct(data.wantsSpent ?? 0);
      } else {
        setIncome(''); setNeedsPct(0); setWantsPct(0);
      }
      setDataLoaded(true);
    });
    return () => { cancelled = true; };
  }, [viewMonth, viewYear]);

  const numIncome  = parseFloat(income) || 0;
  const needsTarget  = numIncome * 0.5;
  const wantsTarget  = numIncome * 0.3;
  const savingsTarget = numIncome * 0.2;

  const needsSpent   = needsTarget  * (needsPct  / 100);
  const wantsSpent   = wantsTarget  * (wantsPct  / 100);
  const actualSavings = Math.max(0, numIncome - needsSpent - wantsSpent);
  const savingsPct   = numIncome > 0 ? (actualSavings / numIncome) * 100 : 0;
  const status       = computeStatus(savingsPct);
  const travelContrib = actualSavings * 0.05;

  // DEF-004 FIX: Savings card status text
  const savingsStatusText = () => {
    if (!numIncome) return '— Enter income above to calculate';
    if (actualSavings === 0) {
      return '⚠️ Savings wiped out — spending exceeds income. Reduce Needs or Wants urgently.';
    }
    return `✓ Actual savings: ${savingsPct.toFixed(1)}% of income`;
  };
  const savingsStatusClass = () => {
    if (!numIncome || actualSavings === 0) return 'text-red-500';
    return 'text-green-600';
  };

  const handleSave = async () => {
    if (!income || parseFloat(income) <= 0) {
      setSaveHint('⚠️ Please enter a valid income amount.');
      setHintOk(false);
      return;
    }
    setSaving(true);
    try {
      await saveFinanceData({
        monthlyIncome: numIncome,
        needsSpent: needsPct,   // store slider % values
        wantsSpent: wantsPct,
        savingsSpent: Math.round(actualSavings),
      }, viewMonth, viewYear);
      setSaveHint(`✅ Saved: ${MONTHS[viewMonth]} ${viewYear} — Income ${inrFmt(numIncome)}`);
      setHintOk(true);
      toast.success(`${MONTHS[viewMonth]} ${viewYear} finance data saved!`);
    } catch {
      setSaveHint('❌ Could not save. Please try again.');
      setHintOk(false);
      toast.error('Save failed. Check your connection.');
    } finally {
      setSaving(false);
    }
  };

  const statusConfig = {
    GOOD:     { badge: '✅ GOOD',     cls: 'bg-green-500 text-white',   explainCls: 'bg-green-50 border-green-200 text-green-700',   text: '✅ Savings exceed 30% of income. Your finances are in great shape!' },
    OK:       { badge: '⚠️ OK',       cls: 'bg-yellow-400 text-yellow-900', explainCls: 'bg-yellow-50 border-yellow-200 text-yellow-700', text: '⚠️ Savings are between 15–30% of income. Doing okay — try to reduce spending a bit more.' },
    'AT RISK':{ badge: '🔴 AT RISK',  cls: 'bg-red-500 text-white',     explainCls: 'bg-red-50 border-red-200 text-red-700',       text: '🔴 Savings below 15% of income. Review your Needs and Wants spending urgently.' },
  }[status];

  const buckets = [
    {
      key: 'needs' as const, label: 'Needs', icon: '🏠',
      tag: '50% of income', tagCls: 'bg-blue-100 text-blue-700',
      barCls: 'bg-blue-500', borderCls: 'border-blue-200',
      target: needsTarget, spent: needsSpent, pct: needsPct,
      items: ['Rent / Mortgage','Groceries','Utilities & Transport','Min. debt repayments'],
    },
    {
      key: 'wants' as const, label: 'Wants', icon: '🎭',
      tag: '30% of income', tagCls: 'bg-purple-100 text-purple-700',
      barCls: 'bg-purple-500', borderCls: 'border-purple-200',
      target: wantsTarget, spent: wantsSpent, pct: wantsPct,
      items: ['Dining out','Entertainment & Hobbies','Holidays','Gym memberships'],
    },
  ];

  if (!dataLoaded && user?.role === 'admin') {
    return (
      <AppShell>
        <div className="flex items-center justify-center h-64">
          <div className="text-navy-500 font-body animate-pulse">Loading finance data…</div>
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell>
      <div className="pb-20 md:pb-0 space-y-5">

        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
          <div>
            <h1 className="font-display text-3xl font-bold text-navy-700">Finance</h1>
            <p className="text-gray-500 font-body text-sm mt-0.5">
              {MONTHS[viewMonth]} {viewYear} · Budget Tracker
            </p>
            <p className="text-gray-400 font-body text-xs mt-1">{liveTime}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            {/* 🔴 Entry point to the Investment Horizon Advisor, and now
                SEPARATELY GATED. The old comment here said it needed no gating
                because it shared this page's access rules — that stopped being
                true when Investment Horizon became its own explicitly-granted
                capability. Seeing Finance no longer implies seeing it, so a
                Finance user without the grant would have been shown a button
                that only redirects them away. Rule 19: grep every surface that
                expresses a capability, not just the nav. */}
            {hasInvestmentsAccess(user) && (
              <button
                onClick={() => offlineSafeNavigate(router, '/investments')}
                className="inline-flex items-center gap-2 px-5 py-2.5 bg-navy-700 text-white rounded-xl font-semibold font-body text-sm hover:bg-navy-900 transition-all"
              >
                📈 Investment Horizon
              </button>
            )}
            <div className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-full font-semibold font-body text-sm transition-all ${statusConfig.cls}`}>
              {statusConfig.badge}
            </div>
          </div>
        </div>

        {/* Status explanation */}
        <div className={`rounded-xl p-3.5 border font-body text-sm ${statusConfig.explainCls}`}>
          {statusConfig.text}
        </div>

        {/* Month selector + live clock */}
        <div className="bg-white rounded-xl shadow-card border border-gray-100 p-4 flex flex-wrap items-center gap-3">
          <span className="font-body text-sm font-medium text-gray-700">📅 Month:</span>
          <select
            value={viewMonth}
            onChange={(e) => { setViewMonth(parseInt(e.target.value)); setSaveHint('Enter your monthly net income and click Save.'); setHintOk(false); }}
            className="px-3 py-1.5 rounded-lg border border-gray-200 text-sm font-body outline-none focus:border-navy-500"
          >
            {MONTHS.map((m, i) => <option key={m} value={i}>{m}</option>)}
          </select>
          <select
            value={viewYear}
            onChange={(e) => { setViewYear(parseInt(e.target.value)); setSaveHint('Enter your monthly net income and click Save.'); setHintOk(false); }}
            className="px-3 py-1.5 rounded-lg border border-gray-200 text-sm font-body outline-none focus:border-navy-500"
          >
            {[2024, 2025, 2026, 2027].map(y => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>

        {/* Income panel — manual entry, no slider */}
        <div className="bg-white rounded-xl shadow-card border border-gray-100 p-5">
          <label className="block font-display font-semibold text-navy-700 mb-2 text-sm">
            💵 Monthly Net Income (INR)
          </label>
          <div className="flex gap-3">
            <div className="relative flex-1">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 font-body">₹</span>
              <input
                type="number"
                value={income}
                onChange={(e) => { setIncome(e.target.value); setHintOk(false); setSaveHint('Enter your monthly net income and click Save.'); }}
                placeholder="e.g. 85000"
                min="0"
                step="1000"
                className="w-full pl-7 pr-4 py-2.5 rounded-xl border border-gray-200 focus:border-navy-500 focus:ring-2 focus:ring-navy-100 outline-none font-body text-base"
              />
            </div>
            <button
              onClick={handleSave}
              disabled={saving}
              className="px-5 py-2.5 bg-navy-700 text-white rounded-xl font-semibold font-body hover:bg-navy-900 transition-all disabled:opacity-50 text-sm"
            >
              {saving ? 'Saving…' : '💾 Save'}
            </button>
          </div>
          <p className={`text-xs font-body mt-2 ${hintOk ? 'text-green-600' : 'text-gray-400'}`}>
            {saveHint}
          </p>
        </div>

        {/* Budget buckets grid — Needs & Wants with sliders, Savings auto */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">

          {/* Needs & Wants — with sliders */}
          {buckets.map((b) => {
            const rem = b.target - b.spent;
            const barW = Math.min(b.pct, 100);
            const isOver = rem < 0;
            return (
              <div key={b.key} className={`bg-white rounded-xl shadow-card border ${b.borderCls} p-5 space-y-3`}>
                <div className="flex items-center gap-2">
                  <span className="text-2xl">{b.icon}</span>
                  <div>
                    <h3 className="font-display font-bold text-navy-700 text-sm">{b.label}</h3>
                    <span className={`text-xs px-2 py-0.5 rounded-full font-body font-medium ${b.tagCls}`}>{b.tag}</span>
                  </div>
                </div>
                {/* Progress bar */}
                <div>
                  <div className="flex justify-between text-xs font-body text-gray-400 mb-1">
                    <span>Spent: <strong className="text-gray-700">{inrFmt(b.spent)}</strong></span>
                    <span>Target: <strong className="text-gray-700">{inrFmt(b.target)}</strong></span>
                  </div>
                  <div className="h-2.5 bg-gray-100 rounded-full overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-400 ${isOver ? 'bg-red-500' : barW > 85 ? 'bg-yellow-400' : b.barCls}`}
                      style={{ width: `${barW}%` }}
                    />
                  </div>
                  <p className={`text-xs font-body mt-1 ${isOver ? 'text-red-500' : 'text-green-600'}`}>
                    {isOver ? `⚠ ${inrFmt(Math.abs(rem))} over budget` : `✓ ${inrFmt(rem)} remaining`}
                  </p>
                </div>
                {/* Slider */}
                <div>
                  <div className="flex items-center gap-2">
                    <label className="text-xs text-gray-400 font-body whitespace-nowrap">Spent %</label>
                    <input
                      type="range"
                      min={0}
                      max={120}
                      step={1}
                      value={b.key === 'needs' ? needsPct : wantsPct}
                      onChange={(e) => b.key === 'needs' ? setNeedsPct(parseInt(e.target.value)) : setWantsPct(parseInt(e.target.value))}
                      className="flex-1"
                    />
                    <span className="text-xs text-gray-500 font-body min-w-8 text-right">
                      {b.key === 'needs' ? needsPct : wantsPct}%
                    </span>
                  </div>
                </div>
                {/* Items list */}
                <ul className="space-y-0.5 border-t border-gray-100 pt-3">
                  {b.items.map((item) => (
                    <li key={item} className="text-xs text-gray-400 font-body flex items-center gap-1.5">
                      <span className="text-gray-300">·</span> {item}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}

          {/* Savings — auto-calculated, no slider */}
          <div className={`bg-white rounded-xl shadow-card border ${actualSavings === 0 && numIncome > 0 ? 'border-red-300' : 'border-emerald-200'} p-5 space-y-3`}>
            <div className="flex items-center gap-2">
              <span className="text-2xl">💎</span>
              <div>
                <h3 className="font-display font-bold text-navy-700 text-sm">Savings & Goals</h3>
                <span className="text-xs px-2 py-0.5 rounded-full font-body font-medium bg-emerald-100 text-emerald-700">
                  Auto-calculated
                </span>
              </div>
            </div>
            {/* Progress bar */}
            <div>
              <div className="flex justify-between text-xs font-body text-gray-400 mb-1">
                <span>Saved: <strong className="text-gray-700">{inrFmt(actualSavings)}</strong></span>
                <span>Target: <strong className="text-gray-700">{inrFmt(savingsTarget)}</strong></span>
              </div>
              <div className="h-2.5 bg-gray-100 rounded-full overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-400 ${actualSavings === 0 && numIncome > 0 ? 'bg-red-500' : 'bg-emerald-500'}`}
                  style={{ width: `${Math.min((numIncome > 0 ? (actualSavings / savingsTarget) * 100 : 0), 100)}%` }}
                />
              </div>
              {/* DEF-004 FIX: Contextual savings status text */}
              <p className={`text-xs font-body mt-1 ${savingsStatusClass()}`}>
                {savingsStatusText()}
              </p>
            </div>
            {/* DEF-004: Extra warning banner when savings wiped out */}
            {actualSavings === 0 && numIncome > 0 && (
              <div className="bg-red-50 border border-red-200 rounded-lg p-2.5 text-xs text-red-600 font-body">
                🚨 Your Needs and Wants spending exceeds your total income. You are saving nothing this month.
              </div>
            )}
            <div className="bg-gray-50 rounded-lg p-2.5 text-xs text-gray-500 font-body">
              Formula: Income − Needs spent − Wants spent
            </div>
            <ul className="space-y-0.5 border-t border-gray-100 pt-3">
              {['Emergency fund','Superannuation','Stocks / Index funds','Extra debt payoff'].map((item) => (
                <li key={item} className="text-xs text-gray-400 font-body flex items-center gap-1.5">
                  <span className="text-gray-300">·</span> {item}
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* Summary row */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="bg-white rounded-xl shadow-card border border-gray-100 p-4">
            <div className="text-gray-400 text-xs font-body mb-1">Total income</div>
            <div className="font-display font-bold text-2xl text-blue-600">{inrFmt(numIncome)}</div>
          </div>
          <div className="bg-white rounded-xl shadow-card border border-gray-100 p-4">
            <div className="text-gray-400 text-xs font-body mb-1">Actual savings this month</div>
            <div className={`font-display font-bold text-2xl ${actualSavings === 0 && numIncome > 0 ? 'text-red-500' : 'text-emerald-600'}`}>
              {inrFmt(actualSavings)}
            </div>
          </div>
          <div className="bg-white rounded-xl shadow-card border border-sky-100 p-4">
            <div className="text-gray-400 text-xs font-body mb-1">✈️ Travel pool contribution (5%)</div>
            <div className="font-display font-bold text-2xl text-sky-600">{inrFmt(travelContrib)}</div>
          </div>
        </div>

        {/* Save button */}
        <div className="flex justify-end pb-6">
          <button
            onClick={handleSave}
            disabled={saving}
            className="px-8 py-3 bg-navy-700 text-white rounded-xl font-semibold font-body hover:bg-navy-900 transition-all disabled:opacity-50 shadow-card"
          >
            {saving ? '💾 Saving…' : '💾 Save Finance Data'}
          </button>
        </div>

      </div>
    </AppShell>
  );
}
