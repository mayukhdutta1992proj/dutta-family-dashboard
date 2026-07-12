'use client';
// src/app/members/page.tsx
// Access Control — the admin center for managing who can log in and what
// each family member is allowed to do.
//
// - Add / remove members and set their role
// - Document access level (View only / Edit / Full) per member
// - Feature access (AI travel assistant) per member — extensible: new
//   toggles here map 1:1 to capability keys in src/lib/permissions.ts
// - Session duration per member (System Admin only)
//
// Any admin-role member can manage these, EXCEPT session duration, which
// stays restricted to the hardcoded System Admin login.

import { useState, useEffect } from 'react';
import AppShell from '@/components/layout/AppShell';
import { useAuth } from '@/contexts/AuthContext';
import toast from 'react-hot-toast';

type DocAccessLevel = 'view' | 'edit' | 'full';

interface MemberPermissions {
  docAccess: DocAccessLevel;
  travelAiChat: boolean;
}

interface Member {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'general';
  addedBy?: string;
  sessionDurationHours?: number;
  permissions: MemberPermissions;
  isLockedOut?: boolean;
}

const DOC_ACCESS_LEVELS: { value: DocAccessLevel; label: string; hint: string }[] = [
  { value: 'view', label: 'View only', hint: 'View documents only' },
  { value: 'edit', label: 'Edit',      hint: 'View, download & upload' },
  { value: 'full', label: 'Full',      hint: 'Edit plus delete' },
];

const DURATION_PRESETS = [
  { label: '1 hour', hours: 1 }, { label: '8 hours', hours: 8 }, { label: '24 hours', hours: 24 },
  { label: '3 days', hours: 72 }, { label: '7 days', hours: 168 }, { label: '14 days', hours: 336 }, { label: '30 days', hours: 720 },
];

function formatDuration(hours?: number): string {
  const h = hours ?? 24;
  const preset = DURATION_PRESETS.find((p) => p.hours === h);
  if (preset) return preset.label;
  return h < 24 ? `${h}h` : `${Math.round(h / 24)} days`;
}

export default function AccessControlPage() {
  const { user } = useAuth();
  const isSystemAdmin = user?.name === 'Admin' && user?.role === 'admin';

  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [removingEmail, setRemovingEmail] = useState<string | null>(null);

  // Add-member form
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'admin' | 'general'>('general');
  const [adding, setAdding] = useState(false);

  const loadMembers = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin/members');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setMembers(data.members || []);
    } catch {
      toast.error('Could not load members.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { loadMembers(); }, []);

  const patchMember = async (email: string, payload: any, successMsg: string) => {
    setSavingId(email);
    try {
      const res = await fetch('/api/admin/members', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, ...payload }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error || 'Could not save.'); return false; }
      toast.success(successMsg);
      await loadMembers();
      return true;
    } catch {
      toast.error('Could not save. Try again.');
      return false;
    } finally {
      setSavingId(null);
    }
  };

  const setDocAccess = (m: Member, level: DocAccessLevel) =>
    patchMember(m.email, { permissions: { docAccess: level } }, `${m.name}: document access set to ${level === 'full' ? 'Full' : level === 'edit' ? 'Edit' : 'View only'}.`);

  const setTravelAi = (m: Member, on: boolean) =>
    patchMember(m.email, { permissions: { travelAiChat: on } }, `${m.name}: AI travel assistant ${on ? 'enabled' : 'disabled'}.`);

  const setDuration = (m: Member, hours: number) =>
    patchMember(m.email, { sessionDurationHours: hours }, `${m.name}: session set to ${formatDuration(hours)}. Applies within a few minutes.`);

  const handleUnlock = (m: Member) =>
    patchMember(m.email, { unlockOtp: true }, `${m.name} unlocked — they have 3 fresh attempts now.`);

  const handleForceLogout = (m: Member) => {
    if (!confirm(`Force logout ${m.name}? They'll be signed out of any device they're currently logged in on, within about a minute (or instantly once they're back online, if offline). They can log back in right away — this doesn't remove their access.`)) return;
    patchMember(m.email, { forceLogout: true }, `${m.name} has been signed out.`);
  };

  const handleAdd = async () => {
    if (!name.trim() || !email.trim()) { toast.error('Enter both name and email.'); return; }
    setAdding(true);
    try {
      const res = await fetch('/api/admin/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), email: email.trim(), role, addedBy: user?.name }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error || 'Could not add member.'); return; }
      toast.success(`${name.trim()} added. They can log in now.`);
      setName(''); setEmail(''); setRole('general'); setShowForm(false);
      loadMembers();
    } catch {
      toast.error('Could not add member. Try again.');
    } finally {
      setAdding(false);
    }
  };

  const handleRemove = async (m: Member) => {
    if (!confirm(`Remove ${m.name} (${m.email})? They lose access immediately.`)) return;
    setRemovingEmail(m.email);
    try {
      const res = await fetch('/api/admin/members', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: m.email }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error || 'Could not remove member.'); return; }
      toast.success(`${m.name} removed.`);
      loadMembers();
    } catch {
      toast.error('Could not remove member. Try again.');
    } finally {
      setRemovingEmail(null);
    }
  };

  const adminCount = members.filter((m) => m.role === 'admin').length;
  const generalCount = members.length - adminCount;

  return (
    <AppShell>
      <div className="pb-20 md:pb-0 max-w-4xl space-y-5">

        {/* Header */}
        <div className="flex items-end justify-between flex-wrap gap-3">
          <div>
            <p className="text-xs font-body font-semibold text-gold-500 uppercase tracking-wider mb-1">Admin</p>
            <h1 className="font-display text-2xl md:text-3xl font-bold text-navy-700">Access Control</h1>
            <p className="text-gray-500 font-body mt-1 text-sm">
              Manage who can log in and what each person can do. Changes apply within a few minutes.
            </p>
          </div>
          <div className="flex gap-4 text-center">
            <div>
              <div className="font-display text-2xl font-bold text-navy-700">{members.length}</div>
              <div className="text-[11px] text-gray-400 font-body uppercase tracking-wide">Members</div>
            </div>
            <div>
              <div className="font-display text-2xl font-bold text-gold-500">{adminCount}</div>
              <div className="text-[11px] text-gray-400 font-body uppercase tracking-wide">Admins</div>
            </div>
            <div>
              <div className="font-display text-2xl font-bold text-navy-400">{generalCount}</div>
              <div className="text-[11px] text-gray-400 font-body uppercase tracking-wide">General</div>
            </div>
          </div>
        </div>

        {/* Add member */}
        {!showForm ? (
          <button
            onClick={() => setShowForm(true)}
            className="px-5 py-2.5 rounded-xl font-semibold font-body text-white text-sm transition-all"
            style={{ background: '#1A2B4A' }}
          >
            + Add member
          </button>
        ) : (
          <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5 space-y-4 fade-in">
            <h3 className="font-display font-bold text-navy-700">New member</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1 font-body">Name</label>
                <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Rina"
                  className="w-full px-4 py-2.5 rounded-xl border border-gray-200 text-sm font-body outline-none focus:border-navy-500" />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1 font-body">Gmail address</label>
                <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="rina@gmail.com"
                  className="w-full px-4 py-2.5 rounded-xl border border-gray-200 text-sm font-body outline-none focus:border-navy-500" />
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1 font-body">Role</label>
              <div className="flex gap-2">
                <button onClick={() => setRole('general')}
                  className={`flex-1 py-2.5 rounded-xl text-sm font-semibold font-body border transition-all
                    ${role === 'general' ? 'bg-navy-700 text-white border-navy-700' : 'bg-white text-gray-600 border-gray-200'}`}>
                  General
                </button>
                <button onClick={() => setRole('admin')}
                  className={`flex-1 py-2.5 rounded-xl text-sm font-semibold font-body border transition-all
                    ${role === 'admin' ? 'bg-gold-400 text-navy-900 border-gold-400' : 'bg-white text-gray-600 border-gray-200'}`}>
                  Admin
                </button>
              </div>
              <p className="text-xs text-gray-400 font-body mt-1.5">
                {role === 'admin'
                  ? 'Full access to everything, including Finance and this Access Control page.'
                  : 'Access to Home, Family, and Travel. Fine-tune their document and feature access below once added.'}
              </p>
            </div>
            <div className="flex gap-2 pt-1">
              <button onClick={handleAdd} disabled={adding}
                className="flex-1 py-2.5 rounded-xl font-semibold font-body text-white text-sm transition-all disabled:opacity-50"
                style={{ background: '#1A2B4A' }}>
                {adding ? 'Adding…' : 'Add member'}
              </button>
              <button onClick={() => { setShowForm(false); setName(''); setEmail(''); setRole('general'); }}
                className="px-5 py-2.5 rounded-xl font-semibold font-body text-gray-500 border border-gray-200 hover:bg-gray-50 text-sm">
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Member access cards */}
        {loading ? (
          <div className="text-center py-12 text-gray-400 font-body">Loading members…</div>
        ) : members.length === 0 ? (
          <div className="text-center py-12 text-gray-400 font-body">No members yet. Add your first above.</div>
        ) : (
          <div className="space-y-3">
            {members.map((m) => {
              const isAdmin = m.role === 'admin';
              const busy = savingId === m.email;
              return (
                <div key={m.id} className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden fade-in">
                  {/* Card header */}
                  <div className="flex items-center justify-between px-5 py-4 border-b border-gray-50">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className={`w-11 h-11 rounded-full flex items-center justify-center text-lg shrink-0
                        ${isAdmin ? 'bg-gold-100' : 'bg-navy-100'}`}>
                        {isAdmin ? '🛡️' : '👤'}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="font-display font-semibold text-navy-700 truncate">{m.name}</p>
                          <span className={`text-[10px] font-semibold font-body px-2 py-0.5 rounded-full uppercase tracking-wide
                            ${isAdmin ? 'bg-gold-100 text-gold-600' : 'bg-gray-100 text-gray-500'}`}>
                            {m.role}
                          </span>
                          {m.isLockedOut && (
                            <span className="text-[10px] font-semibold font-body px-2 py-0.5 rounded-full uppercase tracking-wide bg-red-100 text-red-600">
                              🔒 Locked out
                            </span>
                          )}
                        </div>
                        <p className="text-gray-400 text-xs font-body truncate">{m.email}</p>
                      </div>
                    </div>
                    <button onClick={() => handleRemove(m)} disabled={removingEmail === m.email}
                      className="text-red-400 hover:text-red-600 text-xs font-body disabled:opacity-40 shrink-0"
                      title="Remove member">
                      {removingEmail === m.email ? '…' : 'Remove'}
                    </button>
                  </div>

                  {/* Locked-out banner — too many wrong OTP attempts */}
                  {m.isLockedOut && (
                    <div className="px-5 py-3 bg-red-50 border-b border-red-100 flex items-center justify-between">
                      <p className="text-xs text-red-600 font-body">
                        Locked out from too many incorrect codes. This stays locked until you unlock it — it does not clear on its own.
                      </p>
                      <button onClick={() => handleUnlock(m)} disabled={savingId === m.email}
                        className="ml-3 shrink-0 text-xs font-semibold font-body text-white bg-red-500 hover:bg-red-600 px-3 py-1.5 rounded-lg disabled:opacity-50 transition-all">
                        {savingId === m.email ? '…' : 'Unlock'}
                      </button>
                    </div>
                  )}

                  {/* Access controls */}
                  {isAdmin ? (
                    <div className="px-5 py-4 bg-gold-50/40">
                      <p className="text-xs text-gray-500 font-body">
                        Admins have full access to everything by default — documents, features, and all admin tools. Access controls apply to general members.
                      </p>
                    </div>
                  ) : (
                    <div className="px-5 py-4 space-y-4">
                      {/* Document access */}
                      <div>
                        <div className="flex items-center justify-between mb-2">
                          <span className="text-xs font-semibold font-body text-navy-700 uppercase tracking-wide">Document access</span>
                          {busy && <span className="text-[11px] text-gray-400 font-body">saving…</span>}
                        </div>
                        <div className="grid grid-cols-3 gap-2">
                          {DOC_ACCESS_LEVELS.map((lvl) => {
                            const active = m.permissions.docAccess === lvl.value;
                            return (
                              <button key={lvl.value} onClick={() => !active && setDocAccess(m, lvl.value)} disabled={busy}
                                className={`rounded-xl border px-2 py-2.5 text-center transition-all disabled:opacity-60
                                  ${active ? 'border-navy-500 bg-navy-50 ring-1 ring-navy-200' : 'border-gray-200 bg-white hover:border-navy-300'}`}>
                                <div className={`text-xs font-semibold font-body ${active ? 'text-navy-700' : 'text-gray-600'}`}>{lvl.label}</div>
                                <div className="text-[10px] text-gray-400 font-body mt-0.5 leading-tight">{lvl.hint}</div>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {/* Feature access */}
                      <div>
                        <span className="text-xs font-semibold font-body text-navy-700 uppercase tracking-wide">Feature access</span>
                        <div className="mt-2 flex items-center justify-between bg-gray-50 rounded-xl px-3 py-2.5">
                          <div className="min-w-0">
                            <p className="text-sm font-body text-navy-700">✈️ AI travel assistant</p>
                            <p className="text-[11px] text-gray-400 font-body">Trip planning & suggestions on the Travel page</p>
                          </div>
                          <button onClick={() => setTravelAi(m, !m.permissions.travelAiChat)} disabled={busy}
                            className={`relative w-11 h-6 rounded-full transition-colors shrink-0 disabled:opacity-60
                              ${m.permissions.travelAiChat ? 'bg-emerald-500' : 'bg-gray-300'}`}
                            role="switch" aria-checked={m.permissions.travelAiChat}>
                            <span className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full shadow transition-transform
                              ${m.permissions.travelAiChat ? 'translate-x-5' : ''}`} />
                          </button>
                        </div>
                      </div>

                      {/* Session duration — System Admin only */}
                      <div>
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold font-body text-navy-700 uppercase tracking-wide">Session duration</span>
                          {!isSystemAdmin && (
                            <span className="text-[10px] text-gray-400 font-body">System Admin only</span>
                          )}
                        </div>
                        {isSystemAdmin ? (
                          <select value={m.sessionDurationHours ?? 24} onChange={(e) => setDuration(m, Number(e.target.value))} disabled={busy}
                            className="mt-2 w-full px-3 py-2 rounded-xl border border-gray-200 text-sm font-body outline-none focus:border-navy-500 disabled:opacity-60">
                            {DURATION_PRESETS.map((p) => <option key={p.hours} value={p.hours}>{p.label}</option>)}
                          </select>
                        ) : (
                          <p className="mt-1.5 text-sm font-body text-gray-500">
                            Stays logged in for <strong className="text-navy-700">{formatDuration(m.sessionDurationHours)}</strong>
                          </p>
                        )}
                      </div>

                      {/* Force logout — any admin. Ends whatever session
                          this member currently has active, without
                          removing their access or account. */}
                      <div className="pt-1 border-t border-gray-100">
                        <button onClick={() => handleForceLogout(m)} disabled={busy}
                          className="mt-2 text-xs font-semibold font-body text-red-500 hover:text-red-700 disabled:opacity-50">
                          {busy ? '…' : '🔌 Force logout'}
                        </button>
                        <p className="text-[11px] text-gray-400 font-body mt-0.5">
                          Signs them out of any device they're currently logged in on. They can log back in immediately — this doesn't remove their access.
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </AppShell>
  );
}
