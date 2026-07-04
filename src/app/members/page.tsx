'use client';
// src/app/members/page.tsx
// Admin/Mayukh-only page to add or remove family members who can log in.
// Changes take effect immediately — no code changes or redeploy needed.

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
}

export default function MembersPage() {
  const { user } = useAuth();
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [removingEmail, setRemovingEmail] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'admin' | 'general'>('general');
  const [showForm, setShowForm] = useState(false);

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
        body: JSON.stringify({ name: name.trim(), email: email.trim(), role, addedBy: user?.name }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to add member.');
        return;
      }
      toast.success(`${name.trim()} added! They can log in immediately.`);
      setName(''); setEmail(''); setRole('general'); setShowForm(false);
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
            <div className="flex gap-2 pt-1">
              <button
                onClick={handleAdd} disabled={adding}
                className="flex-1 py-2.5 rounded-xl font-semibold font-body text-white transition-all disabled:opacity-50"
                style={{ background: '#1A2B4A' }}
              >
                {adding ? 'Adding…' : 'Add Member'}
              </button>
              <button
                onClick={() => { setShowForm(false); setName(''); setEmail(''); setRole('general'); }}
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
              <div key={m.id} className="bg-white rounded-xl shadow-card border border-gray-100 p-4 flex items-center justify-between fade-in">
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
            ))}
          </div>
        )}
      </div>
    </AppShell>
  );
}
