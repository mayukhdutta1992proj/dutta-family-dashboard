'use client';
// src/app/family/page.tsx
// Storage: Firebase Storage (Spark plan — free, no credit card)
// Metadata: Cloud Firestore (Spark plan — free)

import { useState, useEffect, useCallback } from 'react';
import { useDropzone } from 'react-dropzone';
import AppShell from '@/components/layout/AppShell';
import { useAuth } from '@/contexts/AuthContext';
import {
  subscribeToFamilyDocs,
  addDocMetadata,
  deleteDocMetadata,
  DocMetadata,
} from '@/lib/firestore';
import {
  uploadFamilyDoc,
  deleteFamilyDoc,
  MAX_FILE_BYTES,
  ALLOWED_MIME_TYPES,
} from '@/lib/storageService';
import { getCategoryBadgeClass, CATEGORY_COLOR_KEYS } from '@/lib/categoryColors';
import { guessExpiryDateFromPdf } from '@/lib/pdfDateExtractor';
import toast from 'react-hot-toast';
import { format } from 'date-fns';

interface Category {
  id: string;
  name: string;
  icon: string;
  color: string;
  driveFolder: string;
}

const inrFmt = (n: number) =>
  (n / (1024 * 1024)).toFixed(1) + ' MB';

function DocCard({
  doc,
  isAdmin,
  categories,
  onDelete,
}: {
  doc: DocMetadata;
  isAdmin: boolean;
  categories: Category[];
  onDelete: (doc: DocMetadata) => void;
}) {
  const cat = categories.find((c) => c.name === doc.category);
  const uploadedAt = doc.uploadedAt
    ? format(new Date(doc.uploadedAt), 'dd MMM yyyy, hh:mm a')
    : 'Unknown date';

  const expiryStatus = (() => {
    if (!doc.expiryDate) return null;
    const daysLeft = Math.ceil((new Date(doc.expiryDate).getTime() - Date.now()) / 86400000);
    const formatted = format(new Date(doc.expiryDate), 'dd MMM yyyy');
    if (daysLeft < 0) return { label: `🔴 Expired ${formatted}`, cls: 'bg-red-100 text-red-700' };
    if (daysLeft <= 5) return { label: `🚨 Expires in ${daysLeft}d (${formatted})`, cls: 'bg-red-100 text-red-700' };
    if (daysLeft <= 15) return { label: `⚠️ Expires in ${daysLeft}d (${formatted})`, cls: 'bg-amber-100 text-amber-700' };
    if (daysLeft <= 30) return { label: `⏰ Expires in ${daysLeft}d (${formatted})`, cls: 'bg-amber-50 text-amber-600' };
    return { label: `✓ Valid until ${formatted}`, cls: 'bg-emerald-50 text-emerald-600' };
  })();

  const appointmentStatus = (() => {
    if (!doc.appointmentDateTime) return null;
    const apptDate = new Date(doc.appointmentDateTime);
    const formatted = format(apptDate, 'dd MMM yyyy, hh:mm a');
    const isPast = apptDate.getTime() < Date.now();
    return {
      label: isPast ? `✓ Appointment was ${formatted}` : `📅 Appointment: ${formatted}`,
      cls: isPast ? 'bg-gray-100 text-gray-500' : 'bg-purple-100 text-purple-700',
    };
  })();

  return (
    <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5 hover:shadow-card-hover transition-shadow">
      <div className="flex items-start justify-between mb-3">
        <div className="flex items-center gap-2">
          <span className="text-2xl">{cat?.icon || '📄'}</span>
          <div>
            <h3 className="font-display font-bold text-navy-700 text-sm leading-tight">{doc.docName}</h3>
            <span className={`text-xs px-2 py-0.5 rounded-full font-body font-medium ${getCategoryBadgeClass(cat?.color || 'gray')}`}>
              {doc.category}
            </span>
          </div>
        </div>
      </div>

      {expiryStatus && (
        <div className={`text-xs font-body font-medium px-2.5 py-1.5 rounded-lg mb-3 ${expiryStatus.cls}`}>
          {expiryStatus.label}
        </div>
      )}

      {appointmentStatus && (
        <div className={`text-xs font-body font-medium px-2.5 py-1.5 rounded-lg mb-3 ${appointmentStatus.cls}`}>
          {appointmentStatus.label}
        </div>
      )}

      <div className="space-y-1 mb-4 text-xs font-body text-gray-400">
        <div className="flex gap-2"><span>📅</span><span className="text-gray-600">{uploadedAt}</span></div>
        <div className="flex gap-2"><span>👤</span><span className="text-gray-600">{doc.uploadedBy}</span></div>
        <div className="flex gap-2"><span>👥</span><span className="text-gray-600">Related to {doc.relatedTo}</span></div>
        <div className="flex gap-2"><span>📁</span><span className="text-gray-500 truncate">{doc.fileName}</span></div>
      </div>

      <div className="flex gap-2 flex-wrap">
        <a
          href={`https://drive.google.com/file/d/${doc.storagePath}/view`}
          target="_blank"
          rel="noopener noreferrer"
          className="flex-1 text-center py-2 text-xs font-semibold font-body rounded-xl bg-navy-700 text-white hover:bg-navy-900 transition-colors"
        >
          👁 View
        </a>
        <a
          href={`/api/drive/download?fileId=${doc.storagePath}&filename=${encodeURIComponent(doc.fileName)}&driveAccountId=${doc.driveAccountId || 'default'}`}
          className="flex-1 text-center py-2 text-xs font-semibold font-body rounded-xl bg-navy-50 text-navy-700 border border-navy-200 hover:bg-navy-100 transition-colors"
        >
          ⬇ Download
        </a>
        {isAdmin && (
          <button
            onClick={() => onDelete(doc)}
            className="py-2 px-3 text-xs font-semibold font-body rounded-xl bg-red-50 text-red-500 border border-red-200 hover:bg-red-100 transition-colors"
          >
            🗑
          </button>
        )}
      </div>
    </div>
  );
}

export default function FamilyPage() {
  const { user } = useAuth();
  const [docs, setDocs]                   = useState<DocMetadata[]>([]);
  const [loading, setLoading]             = useState(true);
  const [uploading, setUploading]         = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [docName, setDocName]             = useState('');
  const [categories, setCategories]       = useState<Category[]>([]);
  const [category, setCategory]           = useState<string>('');
  const [relatedTo, setRelatedTo]         = useState('All');
  const [selectedFile, setSelectedFile]   = useState<File | null>(null);
  const [expiryDate, setExpiryDate]       = useState('');
  const [appointmentDateTime, setAppointmentDateTime] = useState('');
  const [scanningPdf, setScanningPdf]     = useState(false);
  const [expiryAutoFilled, setExpiryAutoFilled] = useState(false);
  const [formErrors, setFormErrors]       = useState<Record<string, string>>({});
  const [filterCategory, setFilterCategory] = useState('All');
  const [filterRelated, setFilterRelated]   = useState('All');
  const [searchQuery, setSearchQuery]       = useState('');
  const [showCategoryManager, setShowCategoryManager] = useState(false);
  const [showDriveManager, setShowDriveManager] = useState(false);
  const [driveAccounts, setDriveAccounts] = useState<Array<{ id: string; label: string; accountEmail: string; usedBytes: number; limitBytes: number; ok: boolean }>>([]);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [forcedAccountId, setForcedAccountId] = useState<string | null>(null);
  const [savingOverride, setSavingOverride] = useState(false);
  const [loadingDriveAccounts, setLoadingDriveAccounts] = useState(false);
  const [newCatName, setNewCatName]       = useState('');
  const [newCatIcon, setNewCatIcon]       = useState('📄');
  const [newCatColor, setNewCatColor]     = useState('gray');
  const [addingCat, setAddingCat]         = useState(false);
  const [removingCatId, setRemovingCatId] = useState<string | null>(null);
  const [memberNames, setMemberNames]     = useState<string[]>([]);

  const loadCategories = async () => {
    try {
      const res = await fetch('/api/admin/categories');
      const data = await res.json();
      if (res.ok) {
        setCategories(data.categories || []);
        if (data.categories?.length && !category) {
          setCategory(data.categories[0].name);
        }
      }
    } catch {
      toast.error('Failed to load categories.');
    }
  };

  const loadMemberNames = async () => {
    try {
      const res = await fetch('/api/members/names');
      const data = await res.json();
      if (res.ok) setMemberNames(data.names || []);
    } catch {
      toast.error('Failed to load family members.');
    }
  };

  useEffect(() => { loadCategories(); loadMemberNames(); }, []);

  const loadDriveAccounts = async () => {
    setLoadingDriveAccounts(true);
    try {
      const res = await fetch('/api/admin/drive-accounts');
      const data = await res.json();
      if (res.ok) {
        setDriveAccounts(data.accounts || []);
        setForcedAccountId(data.forcedAccountId || null);
      }
    } catch {
      toast.error('Failed to load Drive account storage info.');
    } finally {
      setLoadingDriveAccounts(false);
    }
  };

  const handleSetOverride = async (accountId: string | null) => {
    setSavingOverride(true);
    try {
      const res = await fetch('/api/admin/drive-accounts', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to update.');
        return;
      }
      setForcedAccountId(accountId);
      toast.success(accountId ? 'Next uploads will be forced to this drive.' : 'Back to automatic drive selection.');
    } catch {
      toast.error('Failed to update. Please try again.');
    } finally {
      setSavingOverride(false);
    }
  };

  const handleDisconnectDrive = async (acc: { id: string; label: string }) => {
    if (!confirm(`Disconnect ${acc.label}? This only works if it has no documents stored in it.`)) return;
    setDisconnectingId(acc.id);
    try {
      const res = await fetch('/api/admin/drive-accounts', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: acc.id }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Failed to disconnect.');
        return;
      }
      toast.success(`${acc.label} disconnected.`);
      loadDriveAccounts();
    } catch {
      toast.error('Failed to disconnect. Please try again.');
    } finally {
      setDisconnectingId(null);
    }
  };

  // Shows a toast after returning from the "Connect New Drive Account"
  // OAuth flow (Google redirects back here with these query params).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const status = params.get('driveConnect');
    if (status === 'connected') {
      const msg = params.get('driveConnectMsg');
      toast.success(`Connected new Drive account${msg ? `: ${msg}` : ''}!`);
      setShowDriveManager(true);
      loadDriveAccounts();
    } else if (status === 'error') {
      toast.error(params.get('driveConnectMsg') || 'Failed to connect Drive account.');
    }
    if (status) window.history.replaceState({}, '', '/family');
  }, []);

  const handleAddCategory = async () => {
    if (!newCatName.trim()) { toast.error('Please enter a category name.'); return; }
    setAddingCat(true);
    try {
      const res = await fetch('/api/admin/categories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newCatName.trim(), icon: newCatIcon, color: newCatColor, driveFolder: newCatName.trim() }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error || 'Failed to add category.'); return; }
      toast.success(`"${newCatName.trim()}" category added!`);
      setNewCatName(''); setNewCatIcon('📄'); setNewCatColor('gray');
      loadCategories();
    } catch {
      toast.error('Failed to add category.');
    } finally {
      setAddingCat(false);
    }
  };

  const handleRemoveCategory = async (cat: Category) => {
    if (!confirm(`Remove category "${cat.name}"? Existing documents keep their category label, but it won't be selectable for new uploads.`)) return;
    setRemovingCatId(cat.id);
    try {
      const res = await fetch('/api/admin/categories', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: cat.id }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error || 'Failed to remove category.'); return; }
      toast.success(`"${cat.name}" removed.`);
      loadCategories();
    } catch {
      toast.error('Failed to remove category.');
    } finally {
      setRemovingCatId(null);
    }
  };

  // Near-real-time Firestore subscription (polling)
  useEffect(() => {
    const unsub = subscribeToFamilyDocs((fetchedDocs) => {
      setDocs(fetchedDocs);
      setLoading(false);
    });
    return () => unsub();
  }, []);

  const onDrop = useCallback((accepted: File[], rejected: any[]) => {
    if (rejected.length > 0) {
      const code = rejected[0].errors[0]?.code;
      if (code === 'file-too-large') toast.error('File too large. Maximum 10 MB on Spark plan.');
      else if (code === 'file-invalid-type') toast.error('Only PDF, JPG, PNG, WEBP, and DOCX supported.');
      else toast.error('Invalid file.');
      return;
    }
    if (accepted.length > 0) {
      const file = accepted[0];
      setSelectedFile(file);
      if (!docName) setDocName(file.name.replace(/\.[^/.]+$/, ''));

      // Best-effort scan for an expiry/renewal date inside the PDF text.
      // Still fully editable afterward — this is just a convenience guess.
      setExpiryDate('');
      setExpiryAutoFilled(false);
      if (file.type === 'application/pdf') {
        setScanningPdf(true);
        guessExpiryDateFromPdf(file)
          .then((iso) => {
            if (iso) {
              setExpiryDate(iso);
              setExpiryAutoFilled(true);
              toast.success('Found a possible expiry date in the PDF — please double-check it.');
            }
          })
          .finally(() => setScanningPdf(false));
      }
    }
  }, [docName]);

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    multiple: false,
    maxSize: MAX_FILE_BYTES,
    accept: {
      'application/pdf': ['.pdf'],
      'image/jpeg': ['.jpg', '.jpeg'],
      'image/png': ['.png'],
      'image/webp': ['.webp'],
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
    },
  });

  const isAppointmentCategory = category.trim().toLowerCase() === 'appointment';

  const handleUpload = async () => {
    const errs: Record<string, string> = {};
    if (!docName.trim()) errs.docName = 'Document name is required.';
    if (!selectedFile)   errs.file    = 'Please select a file.';
    if (isAppointmentCategory && !appointmentDateTime) errs.appointmentDateTime = 'Appointment date & time is required.';
    if (Object.keys(errs).length) { setFormErrors(errs); return; }
    setFormErrors({});
    setUploading(true);
    setUploadProgress(0);

    try {
      // Upload to Google Drive via server-side API route (automatically
      // picks whichever connected account has room — invisible to the user)
      const { viewURL, downloadURL, storagePath, driveAccountId } = await uploadFamilyDoc(
        selectedFile!,
        category,
        (pct) => setUploadProgress(pct)
      );

      // Save metadata to Firestore (fast lookup, near-real-time sync)
      await addDocMetadata({
        docName,
        category,
        relatedTo,
        uploadedBy: user?.name || 'Unknown',
        expiryDate: expiryDate || null,
        appointmentDateTime: isAppointmentCategory ? appointmentDateTime : null,
        viewURL,
        downloadURL,
        storagePath,
        driveAccountId,
        fileName: selectedFile!.name,
        mimeType: selectedFile!.type,
        size: String(selectedFile!.size),
      });

      toast.success(
        isAppointmentCategory
          ? `"${docName}" uploaded! Appointment confirmation sent.`
          : `"${docName}" uploaded! Family members have been notified.`
      );
      setDocName(''); setCategory(categories[0]?.name || ''); setRelatedTo('All'); setSelectedFile(null);
      setExpiryDate(''); setExpiryAutoFilled(false); setAppointmentDateTime('');
      setUploadProgress(0);
    } catch (err: any) {
      toast.error(err.message || 'Upload failed. Please try again.');
    } finally {
      setUploading(false);
    }
  };

  const handleDelete = async (doc: DocMetadata) => {
    if (user?.role !== 'admin') { toast.error('Only Admin can delete documents.'); return; }
    if (!confirm(`Delete "${doc.docName}"? This cannot be undone.`)) return;
    try {
      // Delete from Storage first, then Firestore metadata
      if (doc.storagePath) await deleteFamilyDoc(doc.storagePath, doc.driveAccountId);
      await deleteDocMetadata(doc.id!);
      toast.success(`"${doc.docName}" deleted.`);
    } catch (err: any) {
      toast.error(err.message || 'Delete failed.');
    }
  };

  const filteredDocs = docs.filter((doc) => {
    if (filterCategory !== 'All' && doc.category !== filterCategory) return false;
    if (filterRelated !== 'All' && doc.relatedTo !== filterRelated) return false;
    if (searchQuery && !doc.docName.toLowerCase().includes(searchQuery.toLowerCase())) return false;
    return true;
  });

  return (
    <AppShell>
      <div className="pb-20 md:pb-0 space-y-5">

        {/* Header */}
        <div>
          <h1 className="font-display text-3xl font-bold text-navy-700">Family</h1>
          <p className="text-gray-500 font-body text-xs mt-1">
            📦 Google Drive · ⚡ Firestore real-time sync
          </p>
        </div>

        {/* Upload panel */}
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5">
          <h2 className="font-display font-bold text-navy-700 text-base mb-4">📤 Upload Document</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1 font-body">Document Name *</label>
              <input type="text" value={docName}
                onChange={(e) => { setDocName(e.target.value); setFormErrors(f => ({...f, docName:''})); }}
                placeholder="e.g. Mayukh Health Insurance 2026"
                className={`w-full px-3 py-2 rounded-xl border text-sm font-body outline-none transition-all
                  ${formErrors.docName ? 'border-red-400 bg-red-50' : 'border-gray-200 focus:border-navy-500'}`}
              />
              {formErrors.docName && <p className="text-red-500 text-xs mt-1">⚠️ {formErrors.docName}</p>}
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1 font-body">Category</label>
              <select value={category} onChange={(e) => setCategory(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-gray-200 focus:border-navy-500 outline-none text-sm font-body">
                {categories.map(c => <option key={c.id} value={c.name}>{c.icon} {c.name}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1 font-body">Related To</label>
              <select value={relatedTo} onChange={(e) => setRelatedTo(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-gray-200 focus:border-navy-500 outline-none text-sm font-body">
                {memberNames.map(m => <option key={m} value={m}>{m}</option>)}
                <option value="All">All</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1 font-body">Uploaded By</label>
              <input type="text" value={user?.name || ''} disabled
                className="w-full px-3 py-2 rounded-xl border border-gray-100 bg-gray-50 text-gray-400 text-sm font-body" />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1 font-body">
                Expiry Date <span className="text-gray-400 font-normal">(optional)</span>
              </label>
              <input
                type="date"
                value={expiryDate}
                onChange={(e) => { setExpiryDate(e.target.value); setExpiryAutoFilled(false); }}
                className="w-full px-3 py-2 rounded-xl border border-gray-200 focus:border-navy-500 outline-none text-sm font-body"
              />
              {scanningPdf && (
                <p className="text-xs text-blue-500 font-body mt-1 animate-pulse">🔍 Scanning PDF for an expiry date…</p>
              )}
              {expiryAutoFilled && !scanningPdf && (
                <p className="text-xs text-emerald-600 font-body mt-1">✓ Auto-detected from the PDF — please verify it's correct.</p>
              )}
              {expiryDate && (
                <p className="text-xs text-gray-400 font-body mt-1">
                  Family will be emailed reminders 30, 15, and 5 days before this date.
                </p>
              )}
            </div>
            {isAppointmentCategory && (
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1 font-body">
                  Appointment Date & Time <span className="text-red-400">*</span>
                </label>
                <input
                  type="datetime-local"
                  value={appointmentDateTime}
                  onChange={(e) => { setAppointmentDateTime(e.target.value); setFormErrors((prev) => ({ ...prev, appointmentDateTime: '' })); }}
                  className={`w-full px-3 py-2 rounded-xl border text-sm font-body outline-none transition-all
                    ${formErrors.appointmentDateTime ? 'border-red-400 bg-red-50' : 'border-gray-200 focus:border-navy-500'}`}
                />
                {formErrors.appointmentDateTime && <p className="text-red-500 text-xs mt-1">⚠️ {formErrors.appointmentDateTime}</p>}
                <p className="text-xs text-gray-400 font-body mt-1">
                  The uploader and "Related To" member get a confirmation now, and a reminder on the day.
                </p>
              </div>
            )}
          </div>

          {/* Dropzone */}
          <div {...getRootProps()}
            className={`border-2 border-dashed rounded-xl p-5 text-center cursor-pointer transition-colors mb-3
              ${isDragActive ? 'border-navy-500 bg-navy-50' : 'border-gray-200 hover:border-navy-300'}
              ${formErrors.file ? 'border-red-300 bg-red-50' : ''}`}>
            <input {...getInputProps()} />
            {selectedFile ? (
              <div className="space-y-1">
                <div className="text-3xl">📎</div>
                <p className="font-body text-sm font-semibold text-navy-700">{selectedFile.name}</p>
                <p className="text-xs text-gray-400">{inrFmt(selectedFile.size)} · Click to change</p>
              </div>
            ) : (
              <div className="space-y-1">
                <div className="text-4xl">☁️</div>
                <p className="font-body text-sm text-gray-600">
                  {isDragActive ? 'Drop your file here…' : 'Drag & drop, or click to browse'}
                </p>
                <p className="text-xs text-gray-400">PDF, JPG, PNG, WEBP, DOCX · Max 10 MB</p>
              </div>
            )}
          </div>
          {formErrors.file && <p className="text-red-500 text-xs mb-2">⚠️ {formErrors.file}</p>}

          {/* Progress bar */}
          {uploading && (
            <div className="mb-3">
              <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                <div className="h-full bg-navy-500 rounded-full transition-all duration-200"
                  style={{ width: `${uploadProgress}%` }} />
              </div>
              <p className="text-xs text-gray-400 font-body mt-1">
                Uploading to Google Drive… {uploadProgress}%
              </p>
            </div>
          )}

          <button onClick={handleUpload} disabled={uploading}
            className="w-full py-2.5 bg-navy-700 text-white rounded-xl font-semibold font-body hover:bg-navy-900 transition-all disabled:opacity-50 text-sm">
            {uploading ? '⬆️ Uploading…' : '⬆️ Upload to Google Drive'}
          </button>
        </div>

        {/* Filter bar */}
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-3">
          <div className="flex flex-wrap gap-2">
            <input type="text" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="🔍 Search documents…"
              className="flex-1 min-w-32 px-3 py-2 rounded-xl border border-gray-200 focus:border-navy-500 outline-none text-sm font-body" />
            <select value={filterCategory} onChange={(e) => setFilterCategory(e.target.value)}
              className="px-3 py-2 rounded-xl border border-gray-200 text-sm font-body outline-none">
              <option value="All">All Categories</option>
              {categories.map(c => <option key={c.id} value={c.name}>{c.icon} {c.name}</option>)}
            </select>
            <select value={filterRelated} onChange={(e) => setFilterRelated(e.target.value)}
              className="px-3 py-2 rounded-xl border border-gray-200 text-sm font-body outline-none">
              {memberNames.map(m => <option key={m} value={m}>{m}</option>)}
              <option value="All">All Members</option>
            </select>
            {user?.role === 'admin' && (
              <button
                onClick={() => setShowCategoryManager(v => !v)}
                className="px-3 py-2 rounded-xl border border-gray-200 text-sm font-body text-navy-700 hover:bg-gray-50 transition-colors"
              >
                ⚙️ Categories
              </button>
            )}
            {user?.role === 'admin' && (
              <button
                onClick={() => { setShowDriveManager(v => !v); if (!showDriveManager) loadDriveAccounts(); }}
                className="px-3 py-2 rounded-xl border border-gray-200 text-sm font-body text-navy-700 hover:bg-gray-50 transition-colors"
              >
                🗄️ Storage
              </button>
            )}
          </div>
        </div>

        {/* Manage Categories panel — Admin only */}
        {user?.role === 'admin' && showCategoryManager && (
          <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5 space-y-4 fade-in">
            <h3 className="font-display font-bold text-navy-700 text-sm">⚙️ Manage Document Categories</h3>

            <div className="space-y-2">
              {categories.map((c) => (
                <div key={c.id} className="flex items-center justify-between bg-gray-50 rounded-xl px-3 py-2">
                  <span className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full font-body font-medium ${getCategoryBadgeClass(c.color)}`}>
                    {c.icon} {c.name}
                  </span>
                  <button
                    onClick={() => handleRemoveCategory(c)}
                    disabled={removingCatId === c.id}
                    className="text-red-400 hover:text-red-600 text-xs font-body disabled:opacity-40"
                  >
                    {removingCatId === c.id ? '…' : '🗑 Remove'}
                  </button>
                </div>
              ))}
            </div>

            <div className="border-t border-gray-100 pt-4">
              <p className="text-xs font-medium text-gray-700 mb-2 font-body">Add New Category</p>
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                <input type="text" value={newCatName} onChange={(e) => setNewCatName(e.target.value)}
                  placeholder="e.g. School Records"
                  className="sm:col-span-2 px-3 py-2 rounded-xl border border-gray-200 text-sm font-body outline-none focus:border-navy-500" />
                <input type="text" value={newCatIcon} onChange={(e) => setNewCatIcon(e.target.value)}
                  placeholder="📄"
                  maxLength={4}
                  className="px-3 py-2 rounded-xl border border-gray-200 text-sm font-body outline-none focus:border-navy-500 text-center" />
                <select value={newCatColor} onChange={(e) => setNewCatColor(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-gray-200 text-sm font-body outline-none">
                  {CATEGORY_COLOR_KEYS.map(k => <option key={k} value={k}>{k}</option>)}
                </select>
              </div>
              <button
                onClick={handleAddCategory}
                disabled={addingCat}
                className="mt-2 w-full sm:w-auto px-5 py-2 bg-navy-700 text-white rounded-xl font-semibold font-body text-sm hover:bg-navy-900 transition-all disabled:opacity-50"
              >
                {addingCat ? 'Adding…' : '+ Add Category'}
              </button>
            </div>
          </div>
        )}

        {/* Drive Storage panel — visible to any admin, but only System Admin
            can connect a new account */}
        {user?.role === 'admin' && showDriveManager && (
          <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5 space-y-4 fade-in">
            <h3 className="font-display font-bold text-navy-700 text-sm">🗄️ Google Drive Storage</h3>
            <p className="text-xs text-gray-400 font-body">
              New uploads automatically go to whichever connected account has room — family members never see or choose an account.
            </p>

            {loadingDriveAccounts ? (
              <p className="text-xs text-gray-400 font-body">Checking storage…</p>
            ) : (
              <div className="space-y-3">
                {driveAccounts.map((acc) => {
                  const pct = acc.limitBytes > 0 ? Math.min(100, (acc.usedBytes / acc.limitBytes) * 100) : 0;
                  // Shows MB for small amounts (a few GB free tier makes "0.0 GB"
                  // meaningless for a family that's barely started uploading) and
                  // GB once usage is large enough for that to be the useful unit.
                  const formatSize = (bytes: number) => {
                    const gbVal = bytes / (1024 ** 3);
                    if (gbVal < 0.1) return `${(bytes / (1024 ** 2)).toFixed(1)} MB`;
                    return `${gbVal.toFixed(1)} GB`;
                  };
                  const canDisconnect = user?.name === 'Admin' && acc.id !== 'default';
                  return (
                    <div key={acc.id} className="bg-gray-50 rounded-xl px-3 py-2.5">
                      <div className="flex items-center justify-between mb-0.5">
                        <span className="text-xs font-semibold font-body text-navy-700 truncate">{acc.label}</span>
                        <span className="text-xs text-gray-400 font-body shrink-0">
                          {acc.ok ? `${formatSize(acc.usedBytes)} / ${formatSize(acc.limitBytes)}` : 'Unavailable'}
                        </span>
                      </div>
                      <p className="text-[11px] text-gray-400 font-body mb-1.5 truncate">{acc.accountEmail}</p>
                      <div className="h-1.5 bg-gray-200 rounded-full overflow-hidden mb-1.5">
                        <div
                          className={`h-full rounded-full transition-all ${pct > 90 ? 'bg-red-500' : pct > 70 ? 'bg-amber-400' : 'bg-emerald-500'}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      {canDisconnect && (
                        <button
                          onClick={() => handleDisconnectDrive(acc)}
                          disabled={disconnectingId === acc.id}
                          className="text-[11px] text-red-400 hover:text-red-600 font-body disabled:opacity-40"
                        >
                          {disconnectingId === acc.id ? 'Disconnecting…' : 'Disconnect'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {user?.name === 'Admin' && driveAccounts.length > 1 && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-3">
                <p className="text-xs font-semibold font-body text-amber-700 mb-1">🧪 Testing: force next upload to a specific drive</p>
                <p className="text-[11px] text-amber-600 font-body mb-2">
                  Bypasses automatic storage-based selection — useful to verify a drive works without waiting for it to actually fill up.
                </p>
                <select
                  value={forcedAccountId || ''}
                  onChange={(e) => handleSetOverride(e.target.value || null)}
                  disabled={savingOverride}
                  className="w-full px-3 py-2 rounded-lg border border-amber-200 text-xs font-body outline-none focus:border-amber-400 bg-white"
                >
                  <option value="">Auto (recommended)</option>
                  {driveAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>{acc.label}</option>
                  ))}
                </select>
                {forcedAccountId && (
                  <p className="text-[11px] text-amber-700 font-body mt-1.5 font-semibold">
                    ⚠️ Currently forcing uploads to {driveAccounts.find(a => a.id === forcedAccountId)?.label || forcedAccountId}. Remember to set back to Auto when done testing.
                  </p>
                )}
              </div>
            )}

            {user?.name === 'Admin' ? (
              <a
                href="/api/drive/oauth-start"
                className="inline-block px-5 py-2.5 bg-navy-700 text-white rounded-xl font-semibold font-body text-sm hover:bg-navy-900 transition-all"
              >
                + Connect New Drive Account
              </a>
            ) : (
              <p className="text-xs text-gray-400 font-body italic">
                Only the System Admin account can connect a new Drive account.
              </p>
            )}
          </div>
        )}

        {/* Documents grid */}
        {loading ? (
          <div className="text-center py-16 text-gray-400 font-body">
            <div className="text-4xl mb-3 animate-pulse">📂</div>
            <p>Loading documents…</p>
          </div>
        ) : filteredDocs.length === 0 ? (
          <div className="text-center py-16 bg-white rounded-2xl shadow-card border border-gray-100">
            <div className="text-5xl mb-3">📁</div>
            <p className="font-semibold text-gray-500">No documents found</p>
            <p className="text-sm text-gray-400 mt-1">
              {docs.length === 0 ? 'Upload your first family document above.' : 'Try adjusting your filters.'}
            </p>
          </div>
        ) : (
          <div>
            <p className="text-xs text-gray-400 font-body mb-3">
              Showing {filteredDocs.length} of {docs.length} document{docs.length !== 1 ? 's' : ''}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {filteredDocs.map(doc => (
                <DocCard key={doc.id} doc={doc} isAdmin={user?.role === 'admin'} categories={categories} onDelete={handleDelete} />
              ))}
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
