'use client';
// src/app/members/page.tsx
// Admin/Mayukh-only page to add or remove family members who can log in.
// Changes take effect immediately — no code changes or redeploy needed.
//
// Session duration (how long a member stays logged in before needing to
// re-authenticate) can only be set/changed by the hardcoded System Admin
// account — not even Mayukh's own admin-role OTP login can do this,
// matching the same restriction as Hard Reset on the Travel page.

import { useState, useEffect } from 'react';
import AppShell from '@/components/layout/AppShell';
import { useAuth } from '@/contexts/AuthContext';
import toast from 'react-hot-toast';

interface Member {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'general';
  addedAt?: { _seconds: number } | string;
  addedBy?: string;
  sessionDurationHours?: number;
}

const DURATION_PRESETS = [
  { label: '1 hour',   hours: 1 },
  { label: '8 hours',  hours: 8 },
  { label: '24 hours', hours: 24 },
  { label: '3 days',   hours: 72 },
  { label: '7 days',   hours: 168 },
  { label: '30 days',  hours: 720 },
];

function formatDuration(hours?: number): string {
  const h = hours ?? 24;
  const preset = DURATION_PRESETS.find((p) => p.hours === h);
  if (preset) return preset.label;
  return h < 24 ? `${h}h` : `${Math.round(h / 24)} days`;
}

export default function MembersPage() {
  const { user } = useAuth();
  const isSystemAdmin = user?.name === 'Admin' && user?.role === 'admin';

  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [removingEmail, setRemovingEmail] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'admin' | 'general'>('general');
  const [newDurationHours, setNewDurationHours] = useState(24);
  const [showForm, setShowForm] = useState(false);

  const [editingEmail, setEditingEmail] = useState<string | null>(null);
  const [editDurationHours, setEditDurationHours] = useState(24);
  const [savingDuration, setSavingDuration] = useState(false);

  const loadMembers = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin/members');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setMembers(data.members || []);
    } catch {
      toast.error('Failed to load members.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { loadMembers(); }, []);

  const handleAdd = async () => {
    if (!name.trim() || !email.trim()) {
      toast.error('Please fill in both name and email.');
      return;
    }
    setAdding(true);
    try {
      const res = await fetch('/api/admin/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(), email: email.trim(), role, addedBy: user?.name,
          ...(isSystemAdmin ? { sessionDurationHours: newDurationHours } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to add member.');
        return;
      }
      toast.success(`${name.trim()} added! They can log in immediately.`);
      setName(''); setEmail(''); setRole('general'); setNewDurationHours(24); setShowForm(false);
      loadMembers();
    } catch {
      toast.error('Failed to add member. Please try again.');
    } finally {
      setAdding(false);
    }
  };

  const handleRemove = async (member: Member) => {
    if (!confirm(`Remove ${member.name} (${member.email})? They will no longer be able to log in.`)) return;
    setRemovingEmail(member.email);
    try {
      const res = await fetch('/api/admin/members', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: member.email }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to remove member.');
        return;
      }
      toast.success(`${member.name} removed.`);
      loadMembers();
    } catch {
      toast.error('Failed to remove member. Please try again.');
    } finally {
      setRemovingEmail(null);
    }
  };

  const startEditDuration = (m: Member) => {
    setEditingEmail(m.email);
    setEditDurationHours(m.sessionDurationHours ?? 24);
  };

  const saveDuration = async (email: string) => {
    setSavingDuration(true);
    try {
      const res = await fetch('/api/admin/members', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, sessionDurationHours: editDurationHours }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to update session duration.');
        return;
      }
      toast.success(`Session duration updated to ${formatDuration(editDurationHours)}. Takes effect within a few minutes.`);
      setEditingEmail(null);
      loadMembers();
    } catch {
      toast.error('Failed to update session duration.');
    } finally {
      setSavingDuration(false);
    }
  };

  return (
    <AppShell>
      <div className="pb-20 md:pb-0 max-w-2xl">
        <div className="mb-6 fade-in">
          <h1 className="font-display text-2xl md:text-3xl font-bold text-navy-700">
            👥 Manage Members
          </h1>
          <p className="text-gray-500 font-body mt-1 text-sm">
            Add or remove who can log in to the family dashboard. Changes apply immediately.
          </p>
        </div>

        {/* Add member button / form */}
        {!showForm ? (
          <button
            onClick={() => setShowForm(true)}
            className="mb-6 px-5 py-3 rounded-xl font-semibold font-body text-white transition-all"
            style={{ background: '#1A2B4A' }}
          >
            + Add New Member
          </button>
        ) : (
          <div className="mb-6 bg-white rounded-2xl shadow-card border border-gray-100 p-5 space-y-4 fade-in">
            <h3 className="font-display font-bold text-navy-700">New Member</h3>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1 font-body">Name</label>
              <input
                type="text" value={name} onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Rina"
                className="w-full px-4 py-2.5 rounded-xl border border-gray-200 text-sm font-body outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1 font-body">Gmail Address</label>
              <input
                type="email" value={email} onChange={(e) => setEmail(e.target.value)}
                placeholder="rina@gmail.com"
                className="w-full px-4 py-2.5 rounded-xl border border-gray-200 text-sm font-body outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1 font-body">Access Level</label>
              <div className="flex gap-2">
                <button
                  onClick={() => setRole('general')}
                  className={`flex-1 py-2.5 rounded-xl text-sm font-semibold font-body border transition-all
                    ${role === 'general' ? 'bg-navy-700 text-white border-navy-700' : 'bg-white text-gray-600 border-gray-200'}`}
                >
                  👤 General
                </button>
                <button
                  onClick={() => setRole('admin')}
                  className={`flex-1 py-2.5 rounded-xl text-sm font-semibold font-body border transition-all
                    ${role === 'admin' ? 'bg-gold-400 text-navy-900 border-gold-400' : 'bg-white text-gray-600 border-gray-200'}`}
                >
                  🛡️ Admin
                </button>
              </div>
              <p className="text-xs text-gray-400 font-body mt-1.5">
                {role === 'admin'
                  ? 'Can view Finance, manage members, and access everything.'
                  : 'Can access Home, Family docs, and Travel — not Finance.'}
              </p>
            </div>

            {/* Session duration — System Admin only; everyone else gets the 24h default */}
            {isSystemAdmin && (
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1 font-body">
                  Session Duration <span className="text-gray-400 font-normal">(System Admin only)</span>
                </label>
                <select
                  value={newDurationHours}
                  onChange={(e) => setNewDurationHours(Number(e.target.value))}
                  className="w-full px-4 py-2.5 rounded-xl border border-gray-200 text-sm font-body outline-none focus:border-blue-400"
                >
                  {DURATION_PRESETS.map((p) => (
                    <option key={p.hours} value={p.hours}>{p.label}</option>
                  ))}
                </select>
                <p className="text-xs text-gray-400 font-body mt-1.5">
                  How long they stay logged in before needing to re-authenticate.
                </p>
              </div>
            )}

            <div className="flex gap-2 pt-1">
              <button
                onClick={handleAdd} disabled={adding}
                className="flex-1 py-2.5 rounded-xl font-semibold font-body text-white transition-all disabled:opacity-50"
                style={{ background: '#1A2B4A' }}
              >
                {adding ? 'Adding…' : 'Add Member'}
              </button>
              <button
                onClick={() => { setShowForm(false); setName(''); setEmail(''); setRole('general'); setNewDurationHours(24); }}
                className="px-5 py-2.5 rounded-xl font-semibold font-body text-gray-500 border border-gray-200 hover:bg-gray-50"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Members list */}
        {loading ? (
          <div className="text-center py-10 text-gray-400 font-body">Loading members…</div>
        ) : members.length === 0 ? (
          <div className="text-center py-10 text-gray-400 font-body">No members found.</div>
        ) : (
          <div className="space-y-2.5">
            {members.map((m) => (
              <div key={m.id} className="bg-white rounded-xl shadow-card border border-gray-100 p-4 fade-in">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className={`w-10 h-10 rounded-full flex items-center justify-center text-lg shrink-0
                      ${m.role === 'admin' ? 'bg-gold-100' : 'bg-navy-100'}`}>
                      {m.role === 'admin' ? '🛡️' : '👤'}
                    </div>
                    <div className="min-w-0">
                      <p className="font-display font-semibold text-navy-700 truncate">{m.name}</p>
                      <p className="text-gray-400 text-xs font-body truncate">{m.email}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <span className={`text-xs font-semibold font-body px-2.5 py-1 rounded-full
                      ${m.role === 'admin' ? 'bg-gold-100 text-gold-600' : 'bg-gray-100 text-gray-500'}`}>
                      {m.role === 'admin' ? 'Admin' : 'General'}
                    </span>
                    <button
                      onClick={() => handleRemove(m)}
                      disabled={removingEmail === m.email}
                      className="text-red-400 hover:text-red-600 text-sm font-body disabled:opacity-40"
                      title="Remove member"
                    >
                      {removingEmail === m.email ? '…' : '🗑️'}
                    </button>
                  </div>
                </div>

                {/* Session duration row — visible to everyone, editable by System Admin only */}
                <div className="mt-3 pt-3 border-t border-gray-100 flex items-center justify-between">
                  {editingEmail === m.email ? (
                    <div className="flex items-center gap-2 w-full">
                      <select
                        value={editDurationHours}
                        onChange={(e) => setEditDurationHours(Number(e.target.value))}
                        className="flex-1 px-2 py-1.5 rounded-lg border border-gray-200 text-xs font-body outline-none focus:border-blue-400"
                      >
                        {DURATION_PRESETS.map((p) => (
                          <option key={p.hours} value={p.hours}>{p.label}</option>
                        ))}
                      </select>
                      <button
                        onClick={() => saveDuration(m.email)}
                        disabled={savingDuration}
                        className="px-3 py-1.5 bg-navy-700 text-white rounded-lg text-xs font-semibold font-body disabled:opacity-50"
                      >
                        {savingDuration ? '…' : 'Save'}
                      </button>
                      <button
                        onClick={() => setEditingEmail(null)}
                        className="px-3 py-1.5 text-gray-500 text-xs font-body"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <>
                      <span className="text-xs text-gray-400 font-body">
                        ⏱ Session: <strong className="text-gray-600">{formatDuration(m.sessionDurationHours)}</strong>
                      </span>
                      {isSystemAdmin && (
                        <button
                          onClick={() => startEditDuration(m)}
                          className="text-xs text-blue-500 hover:text-blue-700 font-body underline"
                        >
                          Change
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </AppShell>
  );
}
