// src/lib/firestore.ts
// ─────────────────────────────────────────────────────────────────────────────
// Data layer — talks to our own server-side API routes (Admin SDK) instead
// of the Firestore client SDK. This is necessary because the OTP login
// system authenticates via httpOnly cookies, not Firebase Auth, so
// client-side Firestore security rules have no way to identify the caller.
//
// "subscribeTo*" functions poll every 8s instead of using onSnapshot —
// near-real-time (not instant), which is a fine trade-off for a 4-person
// family app and keeps the security model simple and consistent everywhere.
// ─────────────────────────────────────────────────────────────────────────────

const POLL_INTERVAL_MS = 8000;

// ─── FINANCE (admin only) ───────────────────────────────────────────────────

export interface FinanceData {
  monthlyIncome: number;
  needsSpent:    number;
  wantsSpent:    number;
  savingsSpent:  number;
}

export async function saveFinanceData(data: FinanceData, month?: number, year?: number): Promise<void> {
  const res = await fetch('/api/finance', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...data, month, year }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Save failed' }));
    throw new Error(err.error || 'Save failed');
  }
}

export async function getFinanceData(month?: number, year?: number): Promise<FinanceData | null> {
  const params = new URLSearchParams();
  if (typeof month === 'number') params.set('month', String(month));
  if (typeof year === 'number') params.set('year', String(year));
  const qs = params.toString();
  const res = await fetch(`/api/finance${qs ? `?${qs}` : ''}`);
  if (!res.ok) return null;
  const { data } = await res.json();
  return data;
}

export function subscribeToFinanceData(callback: (data: FinanceData | null) => void) {
  let cancelled = false;
  const load = async () => {
    try {
      const res = await fetch('/api/finance');
      if (!res.ok) { if (!cancelled) callback(null); return; }
      const { data } = await res.json();
      if (!cancelled) callback(data);
    } catch {
      if (!cancelled) callback(null);
    }
  };
  load();
  const interval = setInterval(load, POLL_INTERVAL_MS);
  return () => { cancelled = true; clearInterval(interval); };
}

// ─── TRAVEL POOL (read-only, any authenticated member) ──────────────────────
// Exposes only the computed pool figures — not the full Finance breakdown.

export interface TravelPoolData {
  totalPool: number;         // autoPool + additionalSavings — the real final pool
  autoPool: number;          // year-to-date: 5% of savings summed across every month so far
  monthlyPool: number;       // 5% of the current month's savings only
  additionalSavings: number; // manually added extra contributions
}

export function subscribeToTravelSavings(callback: (data: TravelPoolData) => void) {
  let cancelled = false;
  const load = async () => {
    try {
      const res = await fetch('/api/travel/savings');
      if (!res.ok) { if (!cancelled) callback({ totalPool: 0, autoPool: 0, monthlyPool: 0, additionalSavings: 0 }); return; }
      const data = await res.json();
      if (!cancelled) callback({
        totalPool: data.totalPool || 0,
        autoPool: data.autoPool || 0,
        monthlyPool: data.monthlyPool || 0,
        additionalSavings: data.additionalSavings || 0,
      });
    } catch {
      if (!cancelled) callback({ totalPool: 0, autoPool: 0, monthlyPool: 0, additionalSavings: 0 });
    }
  };
  load();
  const interval = setInterval(load, POLL_INTERVAL_MS);
  return () => { cancelled = true; clearInterval(interval); };
}

// ─── ADDITIONAL SAVINGS (shared, cumulative, any member can add) ───────────

export interface AdditionalSavings {
  additionalSavings: number;
  lastUpdatedBy: string | null;
}

export async function addAdditionalSavings(amount: number): Promise<AdditionalSavings> {
  const res = await fetch('/api/travel/additional-savings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to add savings' }));
    throw new Error(err.error || 'Failed to add savings');
  }
  const data = await res.json();
  return { additionalSavings: data.additionalSavings || 0, lastUpdatedBy: data.lastUpdatedBy || null };
}

// ─── TRAVEL UTILISED (shared, cumulative, any member can add) ──────────────

export interface TravelUtilised {
  utilisedAmount: number;
  lastUpdatedBy: string | null;
}

export function subscribeToTravelUtilised(callback: (data: TravelUtilised) => void) {
  let cancelled = false;
  const load = async () => {
    try {
      const res = await fetch('/api/travel/utilised');
      if (!res.ok) { if (!cancelled) callback({ utilisedAmount: 0, lastUpdatedBy: null }); return; }
      const data = await res.json();
      if (!cancelled) callback({ utilisedAmount: data.utilisedAmount || 0, lastUpdatedBy: data.lastUpdatedBy || null });
    } catch {
      if (!cancelled) callback({ utilisedAmount: 0, lastUpdatedBy: null });
    }
  };
  load();
  const interval = setInterval(load, POLL_INTERVAL_MS);
  return () => { cancelled = true; clearInterval(interval); };
}

export async function addTravelUtilised(amount: number): Promise<TravelUtilised> {
  const res = await fetch('/api/travel/utilised', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to add travel spend' }));
    throw new Error(err.error || 'Failed to add travel spend');
  }
  const data = await res.json();
  return { utilisedAmount: data.utilisedAmount || 0, lastUpdatedBy: data.lastUpdatedBy || null };
}

// ─── FAMILY DOCUMENTS ───────────────────────────────────────────────────────

export interface DocMetadata {
  id?:          string;
  docName:      string;
  category:     string;
  section?:     string; // which Media/Files section this document belongs to
  subfolder?:   string | null; // optional freeform sub-folder within that section
  relatedTo:    string;
  uploadedBy:   string;
  uploadedAt:   string | null;  // ISO string
  expiryDate:   string | null;  // ISO date string (YYYY-MM-DD), optional
  appointmentDateTime: string | null; // ISO datetime string, Appointment category only
  viewURL:      string | null;
  downloadURL:  string | null;
  storagePath:  string | null;
  driveAccountId?: string; // which connected Google Drive account this file lives in ('default' if unset)
  fileName:     string | null;
  mimeType:     string;
  size?:        string;
  hasFile?:     boolean; // false for file-less appointment entries
  offlineAvailable?: boolean; // true if this doc's file is cached for offline viewing on each member's own device
}

export async function addDocMetadata(
  meta: Omit<DocMetadata, 'id' | 'uploadedAt'>
): Promise<string> {
  const res = await fetch('/api/family-docs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(meta),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to save document' }));
    throw new Error(err.error || 'Failed to save document');
  }
  const { id } = await res.json();
  return id;
}

export async function deleteDocMetadata(docId: string): Promise<void> {
  const res = await fetch('/api/family-docs', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ docId }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Delete failed' }));
    throw new Error(err.error || 'Delete failed');
  }
}

// System Admin only — reassigns an already-uploaded document to a
// different category, for correcting mis-filed documents after the fact.
export async function updateDocCategory(docId: string, category: string): Promise<void> {
  const res = await fetch('/api/family-docs', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ docId, category }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to update category' }));
    throw new Error(err.error || 'Failed to update category');
  }
}

// Any admin (not just System Admin) can flag a document as available
// offline — this just marks the intent; the actual caching of the file
// bytes happens separately on each member's own device (see
// src/lib/offlineCache.ts), since offline storage is inherently per-device.
export async function updateDocOfflineAvailability(docId: string, offlineAvailable: boolean): Promise<void> {
  const res = await fetch('/api/family-docs', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ docId, offlineAvailable }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to update offline availability' }));
    throw new Error(err.error || 'Failed to update offline availability');
  }
}

const FAMILY_DOCS_CACHE_KEY = 'dutta_family_docs_cache';

export function subscribeToFamilyDocs(callback: (docs: DocMetadata[]) => void) {
  let cancelled = false;
  const load = async () => {
    try {
      const res = await fetch('/api/family-docs');
      if (!res.ok) throw new Error('fetch failed');
      const { docs } = await res.json();
      if (cancelled) return;
      callback(docs || []);
      // Cache the metadata list itself (not the files) so the page still
      // shows something useful if opened while already offline — the
      // actual file bytes for offline-flagged docs are cached separately,
      // see src/lib/offlineCache.ts.
      try { localStorage.setItem(FAMILY_DOCS_CACHE_KEY, JSON.stringify(docs || [])); } catch { /* storage full — non-critical */ }
    } catch {
      if (cancelled) return;
      // Likely offline — fall back to whatever we last successfully loaded,
      // rather than showing an empty list.
      try {
        const cached = localStorage.getItem(FAMILY_DOCS_CACHE_KEY);
        callback(cached ? JSON.parse(cached) : []);
      } catch {
        callback([]);
      }
    }
  };
  load();
  const interval = setInterval(load, POLL_INTERVAL_MS);
  return () => { cancelled = true; clearInterval(interval); };
}

// ─── TRAVEL PLANS ───────────────────────────────────────────────────────────

export interface TravelEntry {
  id?:         string;
  destination: string;
  mode:        string;
  budget:      number;
  createdBy:   string;
  createdAt?:  string | null;
}

export async function saveTravelEntry(
  entry: Omit<TravelEntry, 'id' | 'createdAt'>
): Promise<string> {
  const res = await fetch('/api/travel/plans', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(entry),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to save travel plan' }));
    throw new Error(err.error || 'Failed to save travel plan');
  }
  const { id } = await res.json();
  return id;
}
