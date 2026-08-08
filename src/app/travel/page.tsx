'use client';
// src/app/travel/page.tsx
// DEF-005 FIX: Warn when utilised travel spend > gross travel pool
// Updated: aggregates 5% of savings across all months of current year

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import AppShell from '@/components/layout/AppShell';
import { useAuth, hasPersonalAccess } from '@/contexts/AuthContext';
import { subscribeToTravelSavings, subscribeToTravelUtilised, addTravelUtilised, addAdditionalSavings, saveTravelEntry } from '@/lib/firestore';
import { offlineSafeNavigate } from '@/lib/offlineSafeNavigate';
import toast from 'react-hot-toast';

type TravelMode = 'air' | 'train' | 'car' | 'none';
type Override = TravelMode | 'auto';

const MONTHS = ['January','February','March','April','May','June',
  'July','August','September','October','November','December'];

const inrFmt = (n: number) =>
  '₹' + Math.round(Math.max(0, n)).toLocaleString('en-IN');

function getTravelMode(budget: number): TravelMode {
  if (budget > 60000) return 'air';
  if (budget > 30000) return 'train';
  if (budget > 5000)  return 'car';
  return 'none';
}

const MODE_DISPLAY: Record<TravelMode, { icon: string; label: string; msg: string; bg: string; border: string; textCls: string }> = {
  air:   { icon: '✈️', label: 'Fly There!',      msg: 'Budget > ₹60,000 — comfortable air travel unlocked!',     bg: 'bg-sky-50',     border: 'border-sky-300',    textCls: 'text-sky-700'     },
  train: { icon: '🚂', label: 'Take the Train',   msg: 'Budget ₹30,000–60,000 — a scenic train journey awaits!', bg: 'bg-purple-50',  border: 'border-purple-300', textCls: 'text-purple-700'  },
  car:   { icon: '🚗', label: 'Road Trip!',       msg: 'Budget ₹5,000–30,000 — perfect for a car adventure!',    bg: 'bg-emerald-50', border: 'border-emerald-300',textCls: 'text-emerald-700' },
  none:  { icon: '😔', label: 'Not yet...',       msg: 'Sorry, no budget to travel. Keep saving! 💪',            bg: 'bg-gray-50',    border: 'border-gray-200',   textCls: 'text-gray-500'    },
};

const MILESTONES = [
  { mode: 'car'   as TravelMode, label: 'Road Trip', threshold: 5000,  icon: '🚗', bg: 'bg-emerald-50',  border: 'border-emerald-200', textCls: 'text-emerald-700' },
  { mode: 'train' as TravelMode, label: 'Train',     threshold: 30000, icon: '🚂', bg: 'bg-purple-50',   border: 'border-purple-200',  textCls: 'text-purple-700'  },
  { mode: 'air'   as TravelMode, label: 'Air Travel',threshold: 60000, icon: '✈️', bg: 'bg-sky-50',      border: 'border-sky-200',     textCls: 'text-sky-700'     },
];

export default function TravelPage() {
  const { user, permissions, loading } = useAuth();
  const router = useRouter();
  const canUseTravelAi = user?.role === 'admin' || permissions?.travelAiChat !== false;
  const NOW = new Date();
  const currentYear = NOW.getFullYear();

  // Client-side route guard — Travel is restricted to Personal-access
  // identities (admin or general member), matching proxy.ts's edge-level
  // check. Only acts once `loading` is false and `user` is definitively
  // known — never redirects on a still-pending/offline check, since
  // `user` (including its persisted personalAccess field) is restored
  // from localStorage synchronously on mount, with no network dependency.
  // This mirrors finance/page.tsx's existing guard pattern.
  useEffect(() => {
    if (!loading && !user) {
      toast.error('Please log in to continue.');
      offlineSafeNavigate(router, '/', { replace: true });
      return;
    }
    if (!loading && user && !hasPersonalAccess(user)) {
      toast.error('This page is restricted to Personal-access members.');
      offlineSafeNavigate(router, '/controller?reason=restricted', { replace: true });
    }
  }, [user, loading, router]);

  // totalPool = autoPool + additionalSavings — the real, final pool that
  // every other calculation (recommended mode, goals, milestones) uses.
  const [totalPool, setTotalPool]     = useState(0);
  const [autoPool, setAutoPool]       = useState(0);
  const [monthlyPool, setMonthlyPool] = useState(0);
  const [additionalSavings, setAdditionalSavings] = useState(0);
  const [savingsUpdatedBy, setSavingsUpdatedBy]   = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [savingsInput, setSavingsInput]           = useState('');
  const [addingSavings, setAddingSavings]         = useState(false);
  const [financeLoaded, setFinanceLoaded] = useState(false);
  const [utilisedInput, setUtilisedInput]   = useState('');
  const [utilisedAmount, setUtilisedAmount] = useState(0);
  const [lastUpdatedBy, setLastUpdatedBy]   = useState<string | null>(null);
  const [addingSpend, setAddingSpend]       = useState(false);
  const [deductErr, setDeductErr]           = useState('');
  const [travelOverride, setTravelOverride] = useState<Override>('auto');
  const [destination, setDestination]       = useState('');
  const [fromLocation, setFromLocation]     = useState('');
  const [aiQuestion, setAiQuestion]         = useState('');
  const [aiAnswer, setAiAnswer]             = useState('');
  const [aiLoading, setAiLoading]           = useState(false);
  const [mapQuery, setMapQuery]             = useState('');
  const [saving, setSaving]                 = useState(false);

  // Clear all local trip-planner / AI assistant state whenever the logged-in
  // user changes (sign-out, sign-in as someone else, or switch-account) —
  // otherwise the next person on a shared device could see the previous
  // person's typed destination, AI question, or AI answer still sitting
  // there. This is local component state, not saved data, so nothing is
  // lost — it's just never meant to persist across a different person's
  // session.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- clears this member's in-progress form fields when the signed-in user changes
    setDestination('');
    setFromLocation('');
    setMapQuery('');
    setAiQuestion('');
    setAiAnswer('');
    setUtilisedInput('');
    setSavingsInput('');
  }, [user?.email]);

  // Subscribe to the year-to-date pool figures (read-only, privacy-scoped)
  useEffect(() => {
    const unsub = subscribeToTravelSavings(({ totalPool, autoPool, monthlyPool, additionalSavings }) => {
      setTotalPool(totalPool);
      setAutoPool(autoPool);
      setMonthlyPool(monthlyPool);
      setAdditionalSavings(additionalSavings);
      setFinanceLoaded(true);
    });
    return () => unsub();
  }, []);

  // Subscribe to the SHARED, cumulative travel-spend total — any family
  // member can add to it, and everyone sees the running total update.
  useEffect(() => {
    const unsub = subscribeToTravelUtilised(({ utilisedAmount, lastUpdatedBy }) => {
      setUtilisedAmount(utilisedAmount);
      setLastUpdatedBy(lastUpdatedBy);
    });
    return () => unsub();
  }, []);

  const netBudget = Math.max(0, totalPool - utilisedAmount);

  const activeMode: TravelMode = travelOverride === 'auto'
    ? getTravelMode(netBudget)
    : travelOverride;
  const modeDisplay = MODE_DISPLAY[activeMode];

  // Goal progress toward ₹60,000 — based on netBudget (what's ACTUALLY
  // available right now, after subtracting travel already spent), not the
  // gross totalPool. Using totalPool here was the bug: it let the goal
  // show "reached!" even when nearly all the pool had already been spent.
  const HALF_YEAR_TARGET = 60000;
  const goalPct = Math.min((netBudget / HALF_YEAR_TARGET) * 100, 100);

  const goalMessage = () => {
    if (netBudget >= 60000) return '🎉 Goal reached! You can fly! Book your tickets now.';
    if (netBudget >= 30000) return `🚂 Train unlocked! Save ${inrFmt(60000 - netBudget)} more to fly.`;
    if (netBudget >= 5000)  return `🚗 Road trip unlocked! Save ${inrFmt(30000 - netBudget)} more for train.`;
    return `💡 Save ${inrFmt(5000 - netBudget)} more to unlock your first road trip!`;
  };

  // Trip planner + AI assistant are only meaningful once the first savings
  // milestone is actually unlocked (Road Trip, ₹5,000 — the lowest tier in
  // MILESTONES above), not just any positive leftover amount. Admins can
  // still use it anytime (e.g. to plan ahead); everyone else sees it grayed
  // out until they've genuinely unlocked a travel-worthy budget.
  const canUseTripPlanner = netBudget >= MILESTONES[0].threshold || user?.role === 'admin';

  // Ask the AI trip assistant (Gemini free tier) a question, with the
  // current destination/mode/budget passed along as context.
  const askAi = async () => {
    if (!aiQuestion.trim()) {
      toast.error('Please enter a question first.');
      return;
    }
    setAiLoading(true);
    setAiAnswer('');
    try {
      const res = await fetch('/api/travel/ai-assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: aiQuestion,
          from: fromLocation || null,
          destination: destination || null,
          mode: modeDisplay?.label || null,
          budget: netBudget,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to get a response.');
        return;
      }
      setAiAnswer(data.answer);
    } catch {
      toast.error('Could not reach the AI assistant. Please try again.');
    } finally {
      setAiLoading(false);
    }
  };

  // Hard reset — wipes utilised amount AND additional savings back to ₹0.
  // Restricted server-side to the hardcoded system Admin account only.
  const hardReset = async () => {
    if (!confirm(
      'Hard Reset will set Travel Spent AND Additional Savings back to ₹0 for this year. ' +
      'This cannot be undone. Are you sure?'
    )) return;
    setResetting(true);
    try {
      const res = await fetch('/api/travel/reset', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error || 'Reset failed.'); return; }
      setUtilisedAmount(0);
      setAdditionalSavings(0);
      setTotalPool(autoPool);
      setLastUpdatedBy(null);
      setSavingsUpdatedBy(null);
      toast.success('Travel amounts have been reset to ₹0.');
    } catch {
      toast.error('Reset failed. Please try again.');
    } finally {
      setResetting(false);
    }
  };

  // Adds to the SHARED additional-savings total (on top of the automatic
  // 5% calculation), visible to every family member.
  const addSavings = async () => {
    const val = parseFloat(savingsInput) || 0;
    if (val <= 0) {
      toast.error('Please enter an amount greater than ₹0.');
      return;
    }
    setAddingSavings(true);
    try {
      const result = await addAdditionalSavings(val);
      setAdditionalSavings(result.additionalSavings);
      setTotalPool(autoPool + result.additionalSavings);
      setSavingsUpdatedBy(result.lastUpdatedBy);
      setSavingsInput('');
      toast.success(`₹${val.toLocaleString('en-IN')} added to the travel pool.`);
    } catch {
      toast.error('Could not save. Please try again.');
    } finally {
      setAddingSavings(false);
    }
  };

  // Adds to the SHARED travel-spend total (visible to every family member),
  // rather than overwriting a personal/local figure.
  const addSpend = async () => {
    const val = parseFloat(utilisedInput) || 0;
    if (val <= 0) {
      setDeductErr('Please enter an amount greater than ₹0.');
      return;
    }
    setAddingSpend(true);
    try {
      const projectedTotal = utilisedAmount + val;
      const result = await addTravelUtilised(val);
      setUtilisedAmount(result.utilisedAmount);
      setLastUpdatedBy(result.lastUpdatedBy);
      setUtilisedInput('');
      if (projectedTotal > totalPool) {
        setDeductErr(
          `⚠️ Total spent (${inrFmt(result.utilisedAmount)}) now exceeds your pool (${inrFmt(totalPool)}). Net budget is capped at ₹0.`
        );
      } else {
        setDeductErr('');
      }
      toast.success(`₹${val.toLocaleString('en-IN')} added to shared travel spend.`);
    } catch {
      toast.error('Could not save. Please try again.');
    } finally {
      setAddingSpend(false);
    }
  };

  const handleSavePlan = async () => {
    if (!destination.trim()) { toast.error('Please enter a destination before saving.'); return; }
    if (activeMode === 'none') { toast.error('No travel budget available.'); return; }
    setSaving(true);
    try {
      await saveTravelEntry({ destination, mode: modeDisplay.label, budget: netBudget, createdBy: user?.name || 'Unknown' });
      toast.success('Travel plan saved!');
    } catch {
      toast.error('Could not save travel plan. Please try again.');
    } finally { setSaving(false); }
  };

  const handleMapSearch = () => {
    if (!destination.trim()) { toast.error('Please enter a destination.'); return; }
    setMapQuery(destination.trim());
  };

  const handleGetDirections = () => {
    if (!destination.trim()) { toast.error('Please enter a destination first.'); return; }
    const origin = fromLocation.trim() ? `&origin=${encodeURIComponent(fromLocation.trim())}` : '';
    window.open(
      `https://www.google.com/maps/dir/?api=1${origin}&destination=${encodeURIComponent(destination.trim())}`,
      '_blank'
    );
  };

  const googleMapsKey = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY;

  return (
    <AppShell>
      <div className="pb-20 md:pb-0 space-y-5">

        {/* Header */}
        <div>
          <h1 className="font-display text-3xl font-bold text-navy-700">Travel</h1>
          <p className="text-gray-500 font-body text-sm mt-0.5">
            Plan your next trip · Budget resets every 1 Jan · Year: {currentYear}
          </p>
        </div>

        {/* Budget hero card */}
        <div className="bg-navy-700 rounded-2xl p-5 shadow-card">
          <div className="flex flex-col sm:flex-row gap-5">
            {/* Left: net budget */}
            <div className="flex-1">
              <p className="text-blue-200 text-xs font-body mb-1">Available Travel Budget</p>
              <p className="font-display text-4xl font-bold text-white">{inrFmt(netBudget)}</p>
              <p className="text-blue-300 text-xs font-body mt-1">
                Aggregated Jan–{MONTHS[NOW.getMonth()]} {currentYear} · Resets 1 Jan
              </p>
            </div>
            {/* Right: breakdown */}
            <div className="flex-1 space-y-2">
              <div className="flex justify-between text-xs font-body bg-white/10 rounded-lg px-3 py-2">
                <span className="text-blue-200">📦 Total pool</span>
                <span className="text-white font-medium">{inrFmt(totalPool)}</span>
              </div>
              <div className="flex justify-between text-xs font-body bg-white/10 rounded-lg px-3 py-2">
                <span className="text-blue-200">📅 Monthly pool</span>
                <span className="text-white font-medium">{inrFmt(monthlyPool)}</span>
              </div>
              <div className="flex justify-between text-xs font-body bg-white/10 rounded-lg px-3 py-2">
                <span className="text-blue-200">➕ Additional savings</span>
                <span className="text-white font-medium">{inrFmt(additionalSavings)}</span>
              </div>
              <div className="flex justify-between text-xs font-body bg-white/10 rounded-lg px-3 py-2">
                <span className="text-blue-200">🧳 Travel spent</span>
                <span className={`font-medium ${utilisedAmount > totalPool ? 'text-red-300' : 'text-white'}`}>
                  − {inrFmt(utilisedAmount)}
                </span>
              </div>
              <div className={`flex justify-between text-xs font-body rounded-lg px-3 py-2 ${utilisedAmount > totalPool ? 'bg-red-900/40' : 'bg-emerald-900/30'}`}>
                <span className="text-emerald-200 font-medium">✅ Net available</span>
                <span className="text-emerald-300 font-bold">{inrFmt(netBudget)}</span>
              </div>
            </div>
          </div>
        </div>

        {/* Shared, incremental additional savings — manual top-up on top of the automatic 5% */}
        <div className="bg-white rounded-2xl shadow-card border border-emerald-100 p-5">
          <h3 className="font-display font-semibold text-navy-700 mb-1 text-sm">
            ➕ Add Additional Savings
          </h3>
          <p className="text-gray-400 text-xs font-body mb-1">
            Got a bonus, gift, or extra cash to put toward travel? Add it here — it tops up the shared Total Pool above.
          </p>
          {savingsUpdatedBy && (
            <p className="text-gray-400 text-xs font-body mb-3">Last added by <strong>{savingsUpdatedBy}</strong></p>
          )}
          <div className="flex gap-3">
            <div className="relative flex-1">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">₹</span>
              <input
                type="number"
                value={savingsInput}
                onChange={(e) => setSavingsInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && addSavings()}
                placeholder="e.g. 5000"
                min="0"
                className="w-full pl-7 pr-4 py-2.5 rounded-xl border border-gray-200 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100 outline-none font-body text-sm"
              />
            </div>
            <button
              onClick={addSavings}
              disabled={addingSavings}
              className="px-5 py-2.5 bg-emerald-600 text-white rounded-xl font-body font-semibold hover:bg-emerald-700 transition-all text-sm disabled:opacity-50"
            >
              {addingSavings ? 'Adding…' : '+ Add'}
            </button>
          </div>
        </div>

        {/* Shared, incremental travel spend — visible to every family member */}
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5">
          <h3 className="font-display font-semibold text-navy-700 mb-1 text-sm">
            🧳 Add Travel Expense
          </h3>
          <p className="text-gray-400 text-xs font-body mb-1">
            Anyone in the family can add an amount here — it&apos;s added to a shared running total that everyone sees.
          </p>
          {lastUpdatedBy && (
            <p className="text-gray-400 text-xs font-body mb-3">Last added by <strong>{lastUpdatedBy}</strong></p>
          )}
          <div className="flex gap-3">
            <div className="relative flex-1">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm">₹</span>
              <input
                type="number"
                value={utilisedInput}
                onChange={(e) => { setUtilisedInput(e.target.value); setDeductErr(''); }}
                onKeyDown={(e) => e.key === 'Enter' && addSpend()}
                placeholder="e.g. 2500"
                min="0"
                className="w-full pl-7 pr-4 py-2.5 rounded-xl border border-gray-200 focus:border-navy-500 focus:ring-2 focus:ring-navy-100 outline-none font-body text-sm"
              />
            </div>
            <button
              onClick={addSpend}
              disabled={addingSpend}
              className="px-5 py-2.5 bg-navy-700 text-white rounded-xl font-body font-semibold hover:bg-navy-900 transition-all text-sm disabled:opacity-50"
            >
              {addingSpend ? 'Adding…' : '+ Add'}
            </button>
          </div>
          {deductErr && (
            <div className={`mt-3 rounded-xl p-3 text-xs font-body border ${
              deductErr.startsWith('⚠️')
                ? 'bg-red-50 border-red-200 text-red-700'
                : 'bg-yellow-50 border-yellow-200 text-yellow-700'
            }`}>
              {deductErr}
            </div>
          )}
          {utilisedAmount > 0 && !deductErr && (
            <p className="text-green-600 text-xs font-body mt-2">
              ✓ {inrFmt(utilisedAmount)} deducted from your travel pool.
            </p>
          )}
        </div>

        {/* Hard reset — system Admin account only */}
        {user?.name === 'Admin' && user?.role === 'admin' && (
          <div className="bg-red-50 rounded-2xl border border-red-200 p-5">
            <h3 className="font-display font-semibold text-red-700 mb-1 text-sm">
              ⚠️ Danger Zone — System Admin Only
            </h3>
            <p className="text-red-500 text-xs font-body mb-3">
              Resets Travel Spent and Additional Savings back to ₹0 for this year. This cannot be undone.
            </p>
            <button
              onClick={hardReset}
              disabled={resetting}
              className="px-4 py-2 bg-red-600 text-white rounded-xl font-body font-semibold text-xs hover:bg-red-700 transition-all disabled:opacity-50"
            >
              {resetting ? 'Resetting…' : '🗑 Hard Reset Travel Amounts'}
            </button>
          </div>
        )}

        {/* Recommended travel mode */}
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5 space-y-4">
          <h3 className="font-display font-semibold text-navy-700 text-sm">🚦 Recommended Travel Mode</h3>
          <div className={`rounded-xl p-4 border-2 flex items-center gap-4 ${modeDisplay.bg} ${modeDisplay.border}`}>
            <span className="text-5xl">{modeDisplay.icon}</span>
            <div>
              <p className={`font-display font-bold text-xl ${modeDisplay.textCls}`}>{modeDisplay.label}</p>
              <p className="text-gray-500 font-body text-sm mt-1">{modeDisplay.msg}</p>
            </div>
          </div>
          {/* Manual override chips */}
          <div>
            <p className="text-xs text-gray-400 font-body mb-2">Manual override:</p>
            <div className="flex gap-2 flex-wrap">
              {(['auto','air','train','car'] as Override[]).map((m) => (
                <button
                  key={m}
                  onClick={() => setTravelOverride(m)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-body font-medium transition-all ${
                    travelOverride === m
                      ? 'bg-navy-700 text-white'
                      : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                  }`}
                >
                  {m === 'auto' ? '🔄 Auto' : m === 'air' ? '✈️ Air' : m === 'train' ? '🚂 Train' : '🚗 Car'}
                </button>
              ))}
            </div>
            {travelOverride !== 'auto' && netBudget > 0 && getTravelMode(netBudget) !== travelOverride && (
              <p className="text-amber-500 text-xs font-body mt-2">
                ⚠️ Manual selection differs from your budget recommendation.
              </p>
            )}
          </div>
        </div>

        {/* Half-year goal card */}
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5">
          <h3 className="font-display font-semibold text-navy-700 text-sm mb-3">
            🎯 Half-Year Savings Goal — Target: {inrFmt(HALF_YEAR_TARGET)}
          </h3>
          <div className="bg-gradient-to-r from-emerald-50 to-teal-50 border border-emerald-200 rounded-xl p-4">
            <div className="flex justify-between text-xs font-body text-emerald-600 mb-1">
              <span>{inrFmt(netBudget)} available</span>
              <span>{goalPct.toFixed(1)}% of {inrFmt(HALF_YEAR_TARGET)}</span>
            </div>
            <div className="h-3 bg-emerald-100 rounded-full overflow-hidden mb-4">
              <div
                className="h-full bg-gradient-to-r from-emerald-400 to-teal-500 rounded-full transition-all duration-500"
                style={{ width: `${goalPct}%` }}
              />
            </div>
            <div className="grid grid-cols-3 gap-2 mb-3">
              {MILESTONES.map((ms) => (
                <div
                  key={ms.mode}
                  className={`rounded-xl p-2.5 text-center border ${ms.bg} ${ms.border} ${netBudget >= ms.threshold ? 'opacity-100' : 'opacity-40'}`}
                >
                  <div className="text-xl">{ms.icon}</div>
                  <div className={`text-xs font-body font-medium mt-1 ${ms.textCls}`}>{ms.label}</div>
                  <div className={`text-xs font-display font-bold ${ms.textCls}`}>{inrFmt(ms.threshold)}</div>
                  {netBudget >= ms.threshold && <div className="text-xs text-emerald-600 mt-0.5">✓ Reached</div>}
                </div>
              ))}
            </div>
            <div className="bg-white/70 rounded-lg px-3 py-2 text-xs text-emerald-700 font-body">
              {goalMessage()}
            </div>
          </div>
        </div>

        {/* Trip planner + AI assistant — combined, gated behind having an
            actual budget to plan with. Admins can always use it (e.g. to
            plan ahead); everyone else sees it grayed out until there's
            money in the pool. */}
        <div className="relative">
          <div className={`bg-white rounded-2xl shadow-card border border-gray-100 p-5 space-y-4 ${!canUseTripPlanner ? 'opacity-40 pointer-events-none select-none' : ''}`}>
            <div>
              <h3 className="font-display font-semibold text-navy-700 text-sm">🗺 Trip Planner</h3>
              <p className="text-gray-400 text-xs font-body mt-0.5">Plan your route and get AI suggestions in one place</p>
            </div>

            <div className="flex items-end gap-2">
              <div className="flex-1">
                <label className="block text-xs font-medium text-gray-500 mb-1 font-body">From</label>
                <input
                  type="text"
                  value={fromLocation}
                  onChange={(e) => setFromLocation(e.target.value)}
                  placeholder="e.g. Kolkata"
                  className="w-full px-3 py-2.5 rounded-xl border border-gray-200 focus:border-navy-500 focus:ring-2 focus:ring-navy-100 outline-none text-sm font-body"
                />
              </div>
              <div className="text-gray-300 pb-2.5">→</div>
              <div className="flex-1">
                <label className="block text-xs font-medium text-gray-500 mb-1 font-body">To</label>
                <input
                  type="text"
                  value={destination}
                  onChange={(e) => setDestination(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleMapSearch()}
                  placeholder="e.g. Darjeeling"
                  className="w-full px-3 py-2.5 rounded-xl border border-gray-200 focus:border-navy-500 focus:ring-2 focus:ring-navy-100 outline-none text-sm font-body"
                />
              </div>
            </div>

            <div className="flex gap-2">
              <button
                onClick={handleMapSearch}
                className="flex-1 px-4 py-2.5 bg-navy-700 text-white rounded-xl font-body font-semibold hover:bg-navy-900 transition-all text-sm"
              >
                🔍 Show on Map
              </button>
              <button
                onClick={handleGetDirections}
                className="flex-1 px-4 py-2.5 bg-white text-navy-700 border border-navy-200 rounded-xl font-body font-semibold hover:bg-navy-50 transition-all text-sm"
              >
                🧭 Get Directions
              </button>
            </div>

            {/* Map embed */}
            {mapQuery && (
              <div className="rounded-xl overflow-hidden border border-gray-200">
                {googleMapsKey ? (
                  <iframe
                    width="100%"
                    height="260"
                    loading="lazy"
                    referrerPolicy="no-referrer-when-downgrade"
                    src={`https://www.google.com/maps/embed/v1/place?key=${googleMapsKey}&q=${encodeURIComponent(mapQuery)}`}
                    className="block"
                  />
                ) : (
                  <div className="bg-blue-50 h-40 flex flex-col items-center justify-center gap-2 text-center p-4">
                    <span className="text-3xl">📍</span>
                    <p className="text-blue-600 font-body text-sm font-medium">{mapQuery}</p>
                    <p className="text-blue-400 text-xs font-body">Google Maps will embed here with your API key configured</p>
                  </div>
                )}
              </div>
            )}

            {/* AI Trip Assistant — free tier, text-based suggestions only (no live prices).
                Hidden for members whose AI travel access has been turned off in Access Control. */}
            {canUseTravelAi && (
            <div className="border-t border-gray-100 pt-4">
              <h3 className="font-display font-semibold text-navy-700 mb-1 text-sm">
                🤖 AI Trip Assistant
              </h3>
              <p className="text-gray-400 text-xs font-body mb-3">
                Ask about itineraries, best time to visit, packing tips, etc. Uses the From/To fields and your budget as context.
              </p>
              {aiAnswer && (
                <div className="bg-navy-50 rounded-xl p-4 text-sm text-navy-800 font-body whitespace-pre-wrap leading-relaxed mb-3">
                  {aiAnswer}
                </div>
              )}
              <div className="flex gap-2">
                <input
                  type="text"
                  value={aiQuestion}
                  onChange={(e) => setAiQuestion(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && !aiLoading && askAi()}
                  placeholder="e.g. Suggest a 3-day itinerary for this trip"
                  className="flex-1 px-3 py-2.5 rounded-xl border border-gray-200 focus:border-navy-500 focus:ring-2 focus:ring-navy-100 outline-none text-sm font-body"
                />
                <button
                  onClick={askAi}
                  disabled={aiLoading}
                  className="px-5 py-2.5 bg-navy-700 text-white rounded-xl font-body font-semibold text-sm hover:bg-navy-900 transition-all disabled:opacity-50 whitespace-nowrap"
                >
                  {aiLoading ? 'Thinking…' : 'Ask'}
                </button>
              </div>
            </div>
            )}
          </div>

          {/* Lock overlay for non-admins with no budget yet */}
          {!canUseTripPlanner && (
            <div className="absolute inset-0 flex items-center justify-center bg-white/60 rounded-2xl">
              <div className="bg-white shadow-card border border-gray-200 rounded-xl px-5 py-4 text-center max-w-xs">
                <div className="text-2xl mb-1">🔒</div>
                <p className="text-navy-700 font-body text-sm font-semibold">Trip planner locked</p>
                <p className="text-gray-500 font-body text-xs mt-1">
                  Reach the Road Trip milestone ({inrFmt(MILESTONES[0].threshold)}) to unlock trip planning and the AI assistant.
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Finance data missing warning */}
        {financeLoaded && totalPool === 0 && (
          <div className="bg-yellow-50 border border-yellow-200 rounded-xl p-4 text-sm text-yellow-700 font-body">
            ⚠️ No savings data found for {currentYear}. Please save your income and spending on the Finance page to see your travel budget here.
          </div>
        )}

        {/* Save plan button */}
        {destination && activeMode !== 'none' && (
          <div className="flex justify-end pb-4">
            <button
              onClick={handleSavePlan}
              disabled={saving}
              className="px-6 py-3 bg-gold-400 text-navy-900 rounded-xl font-display font-bold hover:bg-gold-500 transition-all disabled:opacity-50 shadow-card"
            >
              {saving ? '💾 Saving…' : '💾 Save Travel Plan'}
            </button>
          </div>
        )}

      </div>
    </AppShell>
  );
}
