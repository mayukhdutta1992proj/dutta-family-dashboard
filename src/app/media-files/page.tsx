'use client';
// src/app/family/page.tsx
// Storage: Firebase Storage (Spark plan — free, no credit card)
// Metadata: Cloud Firestore (Spark plan — free)

import { useState, useEffect, useCallback } from 'react';
import { useDropzone } from 'react-dropzone';
import AppShell from '@/components/layout/AppShell';
import { useAuth } from '@/contexts/AuthContext';
import { useVideoUpload } from '@/contexts/VideoUploadContext';
import {
  subscribeToFamilyDocs,
  addDocMetadata,
  deleteDocMetadata,
  updateDocCategory,
  updateDocOfflineAvailability,
  DocMetadata,
} from '@/lib/firestore';
import {
  deleteFamilyDoc,
} from '@/lib/storageService';
import { getCategoryBadgeClass, CATEGORY_COLOR_KEYS } from '@/lib/categoryColors';
import { guessExpiryDateFromPdf } from '@/lib/pdfDateExtractor';
import ImageEditor from '@/components/family/ImageEditor';
import DocumentViewerModal from '@/components/media/DocumentViewerModal';
import { convertImageToPdf, mergeImagesToPdf } from '@/lib/imageToPdf';
import { syncOfflineDocs, isEligibleForOffline, isCached, getCachedBlob, getPdfWorkerBlobUrl, OFFLINE_MAX_BYTES } from '@/lib/offlineCache';
import { canViewSection } from '@/lib/permissions';
import toast from 'react-hot-toast';
import { format } from 'date-fns';

const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const isImageFile = (file: File) => IMAGE_MIME_TYPES.includes(file.type);

interface Category {
  id: string;
  name: string;
  icon: string;
  color: string;
  driveFolder: string;
  excludeDefaultDrive?: boolean;
}

const inrFmt = (n: number) =>
  (n / (1024 * 1024)).toFixed(1) + ' MB';

// A small, unambiguous file-format badge based on the ACTUAL uploaded
// file (mimeType, falling back to the file extension) — separate from the
// category icon, since category describes content ("Insurance",
// "Mediclaim") while this describes format. Colored like familiar app
// iconography (red PDF, blue Word, green Excel, orange PowerPoint) so it
// reads correctly at a glance instead of relying on an ambiguous emoji.
function fileTypeBadge(mimeType?: string, fileName?: string | null): { label: string; className: string } | null {
  const ext = (fileName || '').split('.').pop()?.toLowerCase() || '';
  const type = mimeType || '';

  if (type === 'application/pdf' || ext === 'pdf') return { label: 'PDF', className: 'bg-red-500 text-white' };
  if (type.includes('wordprocessingml') || ext === 'docx' || ext === 'doc') return { label: 'DOC', className: 'bg-blue-600 text-white' };
  if (type.includes('spreadsheetml') || type === 'application/vnd.ms-excel' || ext === 'xlsx' || ext === 'xls') return { label: 'XLS', className: 'bg-emerald-600 text-white' };
  if (type.includes('presentationml') || type === 'application/vnd.ms-powerpoint' || ext === 'pptx' || ext === 'ppt') return { label: 'PPT', className: 'bg-orange-500 text-white' };
  if (type.startsWith('video/') || ['mp4', 'mov', 'webm'].includes(ext)) return { label: 'VIDEO', className: 'bg-purple-600 text-white' };
  if (type.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp'].includes(ext)) return { label: 'IMG', className: 'bg-pink-500 text-white' };
  return null;
}

function DocCard({
  doc,
  isAdmin,
  isSystemAdmin,
  canDownload,
  canDelete,
  isOnline,
  categories,
  onDelete,
  onCategoryChange,
  onOfflineToggle,
}: {
  doc: DocMetadata;
  isAdmin: boolean;
  isSystemAdmin: boolean;
  canDownload: boolean;
  canDelete: boolean;
  isOnline: boolean;
  categories: Category[];
  onDelete: (doc: DocMetadata) => void;
  onCategoryChange: (doc: DocMetadata, newCategory: string) => Promise<void>;
  onOfflineToggle: (doc: DocMetadata) => Promise<void>;
}) {
  const [editingCategory, setEditingCategory] = useState(false);
  const [savingCategory, setSavingCategory] = useState(false);
  const [savingOffline, setSavingOffline] = useState(false);
  const [cachedHere, setCachedHere] = useState(false);
  const [openingOffline, setOpeningOffline] = useState(false);
  const [viewerBlob, setViewerBlob] = useState<Blob | null>(null);
  // Set instead of viewerBlob for the normal online-video case — streams
  // directly rather than requiring the whole file downloaded first. See
  // handleView below and DocumentViewerModal's videoStreamUrl prop.
  const [viewerVideoUrl, setViewerVideoUrl] = useState<string | null>(null);

  useEffect(() => {
    if (doc.offlineAvailable) {
      isCached(doc).then(setCachedHere);
    } else {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- resets the offline-cached flag when this doc no longer has offline availability
      setCachedHere(false);
    }
  }, [doc.offlineAvailable, doc.id]);

  const handleOfflineToggle = async () => {
    setSavingOffline(true);
    try {
      await onOfflineToggle(doc);
    } finally {
      setSavingOffline(false);
    }
  };

  // Unified View handler — works identically online or offline, since
  // both paths just need to get the raw bytes into a Blob, then hand it
  // to the in-app viewer modal. No window.open, no external Drive viewer,
  // no reliance on the browser's own file handling (which is what caused
  // the popup-blocking and inconsistent-preview issues on mobile).
  const handleView = async () => {
    const isVideoFile = (doc.mimeType || '').startsWith('video/');

    // Video streams directly from the server instead of being fully
    // downloaded into memory first — a large video (hundreds of MB to a
    // few GB) would otherwise make "View" hang indefinitely waiting for
    // the whole file, when a <video> element is designed to start
    // playing almost immediately by requesting only the bytes it needs
    // via HTTP Range requests (now supported by /api/drive/download).
    // Only applies while online — an offline-cached video (if one was
    // eligible and cached ahead of time) has no live server to stream
    // from, so it falls through to the normal cached-blob path below,
    // exactly like every other cached document type already does.
    if (isVideoFile && isOnline) {
      setViewerVideoUrl(`/api/drive/download?fileId=${doc.storagePath}&filename=${encodeURIComponent(doc.fileName || 'download')}&driveAccountId=${doc.driveAccountId || 'default'}&inline=1`);
      return;
    }

    setOpeningOffline(true);
    try {
      let blob: Blob | null = null;
      if (isOnline) {
        // Prefer an already-cached copy even while online — instant, and
        // saves bandwidth — falling back to a live fetch if not cached.
        blob = await getCachedBlob(doc);
        if (!blob) {
          const url = `/api/drive/download?fileId=${doc.storagePath}&filename=${encodeURIComponent(doc.fileName || 'download')}&driveAccountId=${doc.driveAccountId || 'default'}`;
          const res = await fetch(url);
          if (res.ok) blob = await res.blob();
        }
      } else {
        blob = await getCachedBlob(doc);
      }

      if (!blob) {
        toast.error(isOnline ? 'Could not load this document.' : 'Not available offline on this device yet — open it once while connected first.');
        return;
      }
      setViewerBlob(blob);
    } finally {
      setOpeningOffline(false);
    }
  };

  const cat = categories.find((c) => c.name === doc.category);
  const uploadedAt = doc.uploadedAt
    ? format(new Date(doc.uploadedAt), 'dd MMM yyyy, hh:mm a')
    : 'Unknown date';

  const expiryStatus = (() => {
    if (!doc.expiryDate) return null;
    // eslint-disable-next-line react-hooks/purity -- deliberately wall-clock-relative "days left" display text, recomputed on every render by design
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
    // eslint-disable-next-line react-hooks/purity -- deliberately wall-clock-relative "is past" display text, recomputed on every render by design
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
          {doc.appointmentDateTime ? (
            // Dynamic date badge showing the ACTUAL appointment day — the
            // plain 📅 emoji always renders a fixed date (e.g. the 17th on
            // Apple devices) regardless of the real appointment, which is
            // misleading. This little tile shows the true day + month.
            <div className="w-10 h-10 rounded-lg overflow-hidden border border-gray-200 shrink-0 flex flex-col items-center justify-center bg-white">
              <div className="w-full bg-purple-500 text-white text-[8px] font-bold text-center leading-tight py-0.5 uppercase">
                {format(new Date(doc.appointmentDateTime), 'MMM')}
              </div>
              <div className="text-navy-700 text-sm font-bold leading-tight">
                {format(new Date(doc.appointmentDateTime), 'd')}
              </div>
            </div>
          ) : (
            <span className="relative shrink-0">
              <span className="text-2xl">{cat?.icon || '📄'}</span>
              {(() => {
                const badge = doc.hasFile !== false ? fileTypeBadge(doc.mimeType, doc.fileName) : null;
                return badge && (
                  <span className={`absolute -bottom-1 -right-2 text-[8px] font-bold px-1 py-0.5 rounded leading-none ${badge.className}`}>
                    {badge.label}
                  </span>
                );
              })()}
            </span>
          )}
          <div className="min-w-0">
            <h3 className="font-display font-bold text-navy-700 text-sm leading-tight">{doc.docName}</h3>
            {editingCategory ? (
              <div className="flex items-center gap-1 mt-1">
                <select
                  defaultValue={doc.category}
                  disabled={savingCategory}
                  autoFocus
                  onChange={async (e) => {
                    const newCat = e.target.value;
                    if (newCat === doc.category) { setEditingCategory(false); return; }
                    setSavingCategory(true);
                    await onCategoryChange(doc, newCat);
                    setSavingCategory(false);
                    setEditingCategory(false);
                  }}
                  onBlur={() => setEditingCategory(false)}
                  className="text-xs px-2 py-1 rounded-lg border border-navy-300 font-body outline-none"
                >
                  {categories.map(c => <option key={c.id} value={c.name}>{c.icon} {c.name}</option>)}
                </select>
                {savingCategory && <span className="text-[10px] text-gray-400 font-body">saving…</span>}
              </div>
            ) : (
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className={`text-xs px-2 py-0.5 rounded-full font-body font-medium ${getCategoryBadgeClass(cat?.color || 'gray')}`}>
                  {doc.category}
                </span>
                {doc.offlineAvailable && (
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-blue-100 text-blue-600 font-body font-medium" title={cachedHere ? 'Cached on this device' : 'Marked offline — not yet cached on this device'}>
                    {cachedHere ? '📥 Offline ready' : '📥 Offline (syncing…)'}
                  </span>
                )}
                {isSystemAdmin && (
                  <button
                    onClick={() => setEditingCategory(true)}
                    className="text-gray-300 hover:text-navy-500 text-xs"
                    title="Change category (System Admin)"
                  >
                    ✏️
                  </button>
                )}
              </div>
            )}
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
        {doc.subfolder && <div className="flex gap-2"><span>🗂️</span><span className="text-gray-600 truncate">{doc.subfolder}</span></div>}
        {doc.fileName && <div className="flex gap-2"><span>📁</span><span className="text-gray-500 truncate">{doc.fileName}</span></div>}
      </div>

      <div className="flex gap-2 flex-wrap">
        {doc.storagePath ? (
          <>
            <button
              onClick={handleView}
              disabled={openingOffline}
              className="flex-1 text-center py-2 text-xs font-semibold font-body rounded-xl bg-navy-700 text-white hover:bg-navy-900 transition-colors disabled:opacity-60"
            >
              {openingOffline ? '…' : !isOnline && !cachedHere ? '👁 View — not cached' : '👁 View'}
            </button>
            {canDownload && isOnline && (
              <a
                href={`/api/drive/download?fileId=${doc.storagePath}&filename=${encodeURIComponent(doc.fileName || 'download')}&driveAccountId=${doc.driveAccountId || 'default'}`}
                className="flex-1 text-center py-2 text-xs font-semibold font-body rounded-xl bg-navy-50 text-navy-700 border border-navy-200 hover:bg-navy-100 transition-colors"
              >
                ⬇ Download
              </a>
            )}
          </>
        ) : (
          <span className="flex-1 text-center py-2 text-xs font-body text-gray-400 italic">📅 Appointment — no file attached</span>
        )}
        {canDelete && (
          <button
            onClick={() => onDelete(doc)}
            className="py-2 px-3 text-xs font-semibold font-body rounded-xl bg-red-50 text-red-500 border border-red-200 hover:bg-red-100 transition-colors"
          >
            🗑
          </button>
        )}
      </div>

      {(viewerBlob || viewerVideoUrl) && (
        <DocumentViewerModal
          blob={viewerBlob}
          videoStreamUrl={viewerVideoUrl || undefined}
          mimeType={doc.mimeType || viewerBlob?.type || 'video/mp4'}
          docName={doc.docName}
          fileName={doc.fileName}
          onClose={() => { setViewerBlob(null); setViewerVideoUrl(null); }}
        />
      )}

      {/* Offline-availability toggle — any admin, only for eligible files */}
      {isAdmin && doc.storagePath && isEligibleForOffline(doc) && (
        <button
          onClick={handleOfflineToggle}
          disabled={savingOffline}
          className="mt-2 text-[11px] font-body text-gray-400 hover:text-navy-600 disabled:opacity-50"
        >
          {savingOffline ? 'Saving…' : doc.offlineAvailable ? '🚫 Remove from offline access' : '📥 Make available offline'}
        </button>
      )}
    </div>
  );
}

export default function MediaFilesPage() {
  const { user, permissions } = useAuth();
  const canUpload = user?.role === 'admin' || permissions?.docAccess === 'edit' || permissions?.docAccess === 'full';
  const canDelete = user?.role === 'admin' || permissions?.docAccess === 'full';
  const canDownload = user?.role === 'admin' || permissions?.docAccess === 'edit' || permissions?.docAccess === 'full';

  // The full list of Media/Files sections (Personal, Others, and any
  // admin-added ones), and which of them this member can actually see —
  // admins always see all of them; general members are admin-configured
  // per section from Access Control. A member only sees tabs for
  // sections they actually have access to, never a disabled one for
  // something they can't use.
  const [allSections, setAllSections] = useState<{ id: string; name: string; icon: string }[]>([]);
  const [sectionsLoaded, setSectionsLoaded] = useState(false);
  const visibleSections = permissions
    ? allSections.filter((s) => canViewSection(user?.role || '', permissions as any, s.name))
    : [];
  const [activeSection, setActiveSection] = useState<string>('others');

  useEffect(() => {
    fetch('/api/admin/media-sections')
      .then((res) => res.json())
      .then((data) => setAllSections(data.sections || []))
      .catch(() => {})
      .finally(() => setSectionsLoaded(true));
  }, []);

  // Once sections + permissions load, land on whichever section is
  // actually accessible — defaults to "others" if available (matching
  // how the single page worked for everyone before this split existed),
  // otherwise whichever one the member does have.
  useEffect(() => {
    if (visibleSections.length === 0) return;
    if (visibleSections.some((s) => s.name === activeSection)) return; // current selection still valid
    const others = visibleSections.find((s) => s.name === 'others');
    // eslint-disable-next-line react-hooks/set-state-in-effect -- lands on a valid section once permissions/sections finish loading
    setActiveSection(others ? others.name : visibleSections[0].name);
  }, [visibleSections.map((s) => s.name).join(',')]);

  const { uploads: videoUploads, startUpload: startVideoUpload } = useVideoUpload();
  // Most recent upload that's still in progress — mirrors the old
  // single-file inline progress bar, even though multiple uploads could
  // technically run at once now (a second one just wouldn't show inline
  // here, but still tracks in the floating indicator on every page).
  // Prefer a file that is actually transferring — with a large batch the
  // most recent one is usually still queued at 0% (VideoUploadContext
  // runs only a few at a time).
  const activeInlineUpload =
    [...videoUploads].reverse().find((u) => u.status === 'uploading' || u.status === 'finalizing') ??
    [...videoUploads].reverse().find((u) => u.status === 'starting');
  const [docs, setDocs]                   = useState<DocMetadata[]>([]);
  const [loading, setLoading]             = useState(true);
  const [isOnline, setIsOnline]           = useState(true);

  // Tracks connectivity so document cards know whether to use the live
  // Drive viewer or fall back to whatever's been cached on this device.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- navigator.onLine isn't available during SSR, so the real value is read post-mount
    setIsOnline(navigator.onLine);
    const goOnline = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  const [docName, setDocName]             = useState('');
  const [categories, setCategories]       = useState<Category[]>([]);
  const [category, setCategory]           = useState<string>('');
  const [relatedTo, setRelatedTo]         = useState('');
  const [subfolder, setSubfolder]         = useState('');
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  // Status of the OS file/photo picker. On iPhone, after tapping ✓ the
  // system prepares every picked item (one at a time, ~0.5 s per photo)
  // before the page receives ANY of them — and silently cancels the whole
  // pick if one item fails. The picker sheet itself can't be drawn on, so
  // this is shown in the page instead: a live "waiting…" timer, then a
  // clear "nothing was received" if the files never arrive.
  const [pickerOpenedAt, setPickerOpenedAt] = useState<number | null>(null);
  const [pickerClosedAt, setPickerClosedAt] = useState<number | null>(null);
  const [pickerNothingReceived, setPickerNothingReceived] = useState(false);
  const [pickerNow, setPickerNow] = useState(() => Date.now());
  const [showImageEditor, setShowImageEditor] = useState<number | null>(null); // index of the file being edited, or null
  const [convertingToPdf, setConvertingToPdf] = useState(false);
  const [expiryDate, setExpiryDate]       = useState('');
  const [appointmentDateTime, setAppointmentDateTime] = useState('');
  const [scanningPdf, setScanningPdf]     = useState(false);
  const [expiryAutoFilled, setExpiryAutoFilled] = useState(false);
  const [formErrors, setFormErrors]       = useState<Record<string, string>>({});
  const [filterCategory, setFilterCategory] = useState('All');
  const [filterRelated, setFilterRelated]   = useState('All');
  const [filterSubfolder, setFilterSubfolder] = useState('All');

  // Avoids a stale subfolder filter from one section hiding everything
  // when switching to the other, where that name may not even exist.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- resets the subfolder filter whenever the active section changes
  useEffect(() => { setFilterSubfolder('All'); }, [activeSection]);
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
  const [suggestingIcon, setSuggestingIcon] = useState(false);
  const [newCatColor, setNewCatColor]     = useState('gray');
  const [newCatExcludeDefault, setNewCatExcludeDefault] = useState(false);
  const [addingCat, setAddingCat]         = useState(false);
  const [removingCatId, setRemovingCatId] = useState<string | null>(null);
  const [memberNames, setMemberNames]     = useState<string[]>([]);

  const loadCategories = async () => {
    try {
      const res = await fetch('/api/admin/categories');
      const data = await res.json();
      if (res.ok) {
        setCategories(data.categories || []);
        // Intentionally do NOT auto-select a category — it stays blank so
        // the person must consciously pick the right one, preventing
        // documents from being silently mis-filed under whatever happened
        // to be first in the list.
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

  // eslint-disable-next-line react-hooks/set-state-in-effect -- fetches categories and member names on mount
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
      // eslint-disable-next-line react-hooks/set-state-in-effect -- opens the Drive manager after returning from the OAuth redirect, read once from the URL on mount
      setShowDriveManager(true);
      loadDriveAccounts();
    } else if (status === 'error') {
      toast.error(params.get('driveConnectMsg') || 'Failed to connect Drive account.');
    }
    if (status) window.history.replaceState({}, '', '/media-files');
  }, []);

  const handleSuggestIcon = async () => {
    if (!newCatName.trim()) return;
    setSuggestingIcon(true);
    try {
      const res = await fetch('/api/admin/categories/suggest-icon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newCatName.trim() }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error || 'Could not get a suggestion.'); return; }
      setNewCatIcon(data.icon);
      if (data.fallback) toast('Used a default icon — feel free to type your own.', { icon: 'ℹ️' });
    } catch {
      toast.error('Could not get a suggestion. Try again or type your own.');
    } finally {
      setSuggestingIcon(false);
    }
  };

  const handleAddCategory = async () => {
    if (!newCatName.trim()) { toast.error('Please enter a category name.'); return; }
    setAddingCat(true);
    try {
      const res = await fetch('/api/admin/categories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newCatName.trim(), icon: newCatIcon, color: newCatColor, driveFolder: newCatName.trim(),
          excludeDefaultDrive: newCatExcludeDefault,
        }),
      });
      const data = await res.json();
      if (!res.ok) { toast.error(data.error || 'Failed to add category.'); return; }
      toast.success(`"${newCatName.trim()}" category added!`);
      setNewCatName(''); setNewCatIcon('📄'); setNewCatColor('gray'); setNewCatExcludeDefault(false);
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
      // Best-effort background sync — caches any newly admin-flagged
      // documents onto THIS device while connected, and cleans up
      // anything no longer flagged. Never blocks the page.
      syncOfflineDocs(fetchedDocs);
    });
    return () => unsub();
  }, []);

  // Proactively caches the PDF viewer's worker script the moment this
  // page loads (while online) — so it's ready before the person ever
  // goes offline, rather than only becoming available after their first
  // successful PDF view (which itself requires being online at that exact
  // moment, defeating the purpose).
  useEffect(() => {
    import('pdfjs-dist').then((pdfjsLib) => getPdfWorkerBlobUrl(pdfjsLib.version)).catch(() => {});
  }, []);

  const MAX_UPLOAD_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB per file — applies to every file type now

  useEffect(() => {
    if (pickerOpenedAt === null) return;
    // How long to keep waiting after the picker has closed with no files
    // yet before calling it "nothing received". Generous, because large
    // iPhone picks can still be preparing after the sheet is gone.
    const PICKER_NOTHING_RECEIVED_MS = 20_000;
    const t = setInterval(() => {
      const now = Date.now();
      setPickerNow(now);
      if (pickerClosedAt !== null && now - pickerClosedAt > PICKER_NOTHING_RECEIVED_MS) {
        setPickerOpenedAt(null);
        setPickerClosedAt(null);
        setPickerNothingReceived(true);
      }
    }, 1000);
    return () => clearInterval(t);
  }, [pickerOpenedAt, pickerClosedAt]);

  const resetPickerStatus = () => {
    setPickerOpenedAt(null);
    setPickerClosedAt(null);
    setPickerNothingReceived(false);
  };

  const onDrop = useCallback((accepted: File[], rejected: any[]) => {
    // Files (or rejections) arrived — the picker round-trip is over.
    setPickerOpenedAt(null);
    setPickerClosedAt(null);
    setPickerNothingReceived(false);

    // A rejected file must NOT throw away the rest of the selection. On
    // iPhone, picking a large batch (e.g. 100 photos) from the Photos
    // library almost always includes at least one file outside the accept
    // list (a GIF, a HEIC/RAW from Files, etc.) — returning early here used
    // to silently drop every other photo in the batch, which is why 2–3
    // photos worked but big selections "didn't add up". Keep the accepted
    // ones and just tell the person which were skipped.
    if (rejected.length > 0) {
      const names = rejected.map((r) => r.file?.name).filter(Boolean) as string[];
      const preview = names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');
      const allBadType = rejected.every((r) => r.errors?.some((e: any) => e.code === 'file-invalid-type'));
      toast.error(
        `${rejected.length} file${rejected.length > 1 ? 's' : ''} skipped (${preview}). ` +
          (allBadType
            ? 'Only PDF, DOCX, PPT/PPTX, XLS/XLSX, JPG, PNG, WEBP, MP4, MOV, and WEBM are supported.'
            : 'Invalid file.'),
        { duration: 6000 }
      );
    }
    if (accepted.length === 0) return;

    const tooLarge = accepted.filter((f) => f.size > MAX_UPLOAD_BYTES);
    if (tooLarge.length > 0) {
      toast.error(`${tooLarge.length > 1 ? 'Some files are' : `"${tooLarge[0].name}" is`} too large. Maximum 10 GB per file.`);
    }
    const validFiles = accepted.filter((f) => f.size <= MAX_UPLOAD_BYTES);
    if (validFiles.length === 0) return;

    // Adds to whatever's already selected, so multiple drag-drop/browse
    // actions can build up one batch — not a replace.
    setSelectedFiles((prev) => [...prev, ...validFiles]);
    // Explicit confirmation of how many arrived — on a phone the list
    // below can be off-screen, and a silent result is indistinguishable
    // from the picker having failed.
    if (validFiles.length > 1) toast.success(`${validFiles.length} files added.`);
    setShowImageEditor(null);
    if (!docName) setDocName(validFiles[0].name.replace(/\.[^/.]+$/, ''));
    // Clear any stale validation errors from a previous failed submit
    // attempt — selecting a file (and auto-filling the name from it)
    // should immediately clear both "file required" and "name required",
    // not wait for the next click on Upload.
    setFormErrors((prev) => ({ ...prev, file: '', docName: '' }));

    // Best-effort scan for an expiry/renewal date inside the PDF text —
    // only when exactly one file is selected in total and it's a PDF, to
    // avoid ambiguity about which file a date belongs to in a batch.
    const allFilesAfterAdd = [...selectedFiles, ...validFiles];
    if (allFilesAfterAdd.length === 1 && allFilesAfterAdd[0].type === 'application/pdf') {
      setExpiryDate('');
      setExpiryAutoFilled(false);
      setScanningPdf(true);
      guessExpiryDateFromPdf(allFilesAfterAdd[0])
        .then((iso) => {
          if (iso) {
            setExpiryDate(iso);
            setExpiryAutoFilled(true);
            toast.success('Found a possible expiry date in the PDF — please double-check it.');
          }
        })
        .finally(() => setScanningPdf(false));
    }
  }, [docName, selectedFiles]);

  const removeSelectedFile = (index: number) => {
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
    setShowImageEditor(null);
  };

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    // Without this, react-dropzone only console.error()s a failure to read
    // the picked files — invisible on a phone, where it just looks like
    // the selection vanished.
    onError: (err) => {
      resetPickerStatus();
      toast.error(`Couldn't read the selected files: ${err?.message || 'unknown error'}`);
    },
    onFileDialogOpen: () => {
      const now = Date.now();
      setPickerOpenedAt(now);
      setPickerClosedAt(null);
      setPickerNothingReceived(false);
      setPickerNow(now);
    },
    // react-dropzone calls this when the page regains focus and the input
    // still has no files — i.e. the picker is gone but nothing arrived
    // (yet). Don't conclude failure immediately: start the grace period.
    onFileDialogCancel: () => setPickerClosedAt(Date.now()),
    multiple: true,
    // No maxSize here — every accepted type shares one 10GB-per-file
    // ceiling now, checked inside onDrop above.
    accept: {
      'application/pdf': ['.pdf'],
      'image/jpeg': ['.jpg', '.jpeg'],
      'image/png': ['.png'],
      'image/webp': ['.webp'],
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
      'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['.pptx'],
      'application/vnd.ms-powerpoint': ['.ppt'],
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
      'application/vnd.ms-excel': ['.xls'],
      'video/mp4': ['.mp4'],
      'video/quicktime': ['.mov'],
      'video/webm': ['.webm'],
    },
  });

  const isAppointmentCategory = category.trim().toLowerCase() === 'appointment';

  // Every file type — documents, photos, video, PPT/XLS — now goes through
  // the same chunked upload pipeline (see VideoUploadContext). One simple,
  // uniform code path, no per-type branching, no separate size limits to
  // maintain. Returns immediately — the AppShell's floating indicator
  // tracks progress from here, so the person is free to keep using the
  // app or navigate away while it continues in the background.
  const handleUpload = async () => {
    const errs: Record<string, string> = {};
    if (!docName.trim()) errs.docName = 'Document name is required.';
    if (!category)       errs.category = 'Please select a category.';
    if (!relatedTo)      errs.relatedTo = 'Please select who this is related to.';
    // A file is required for everything EXCEPT an appointment, which can be
    // a pure calendar entry (date/time + who) with no document attached.
    if (selectedFiles.length === 0 && !isAppointmentCategory) errs.file = 'Please select at least one file.';
    if (isAppointmentCategory && !appointmentDateTime) errs.appointmentDateTime = 'Appointment date & time is required.';
    if (Object.keys(errs).length) { setFormErrors(errs); return; }
    setFormErrors({});

    // File-less appointment → write the calendar record directly, skipping
    // the whole file-upload pipeline (there's nothing to upload). The
    // server still sends the same appointment confirmation email.
    if (isAppointmentCategory && selectedFiles.length === 0) {
      try {
        await addDocMetadata({
          docName, category, relatedTo, section: activeSection, subfolder: subfolder.trim() || null,
          uploadedBy: user?.name || 'Unknown',
          expiryDate: null,
          appointmentDateTime,
          viewURL: null, downloadURL: null, storagePath: null,
          fileName: null, mimeType: '', size: '', driveAccountId: 'default',
        });
        toast.success(`Appointment "${docName}" saved. Confirmation sent.`);
        setDocName(''); setCategory(''); setRelatedTo(''); setSubfolder(''); setSelectedFiles([]); setShowImageEditor(null);
        setExpiryDate(''); setExpiryAutoFilled(false); setAppointmentDateTime('');
      } catch (err: any) {
        toast.error(err.message || 'Failed to save appointment.');
      }
      return;
    }

    // Each selected file becomes its own document. With more than one
    // file, each gets a distinguishing "(n)" suffix on the name so they
    // don't all show up with an identical title in the Family list.
    const multiple = selectedFiles.length > 1;

    // Multiple files landing in the same destination folder (section +
    // subfolder + category) would otherwise each independently resolve
    // that folder inside video-upload-init — a race that can create
    // several duplicate Drive folders of the same name when they fire at
    // nearly the same instant (which this loop deliberately does, for
    // parallel upload speed). Resolving it ONCE here and handing every
    // file the same already-resolved folder eliminates the race
    // entirely, regardless of batch size.
    let resolvedFolderId: string | undefined;
    let resolvedAccountId: string | undefined;
    if (multiple) {
      try {
        const res = await fetch('/api/drive/resolve-upload-folder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ category, section: activeSection, subfolder: subfolder.trim() || undefined }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to prepare upload destination.');
        resolvedFolderId = data.folderId;
        resolvedAccountId = data.driveAccountId;
      } catch (err: any) {
        toast.error(err.message || 'Failed to prepare upload destination. Please try again.');
        return;
      }
    }

    selectedFiles.forEach((file, i) => {
      startVideoUpload({
        file,
        docName: multiple ? `${docName} (${i + 1})` : docName,
        category,
        relatedTo,
        section: activeSection,
        subfolder: subfolder.trim() || undefined,
        expiryDate: expiryDate || null,
        appointmentDateTime: isAppointmentCategory ? appointmentDateTime : null,
        resolvedFolderId,
        resolvedAccountId,
      });
    });
    toast.success(
      multiple
        ? `${selectedFiles.length} uploads started — tracked at the bottom of your screen.`
        : `"${docName}" upload started — tracked at the bottom of your screen.`
    );
    setDocName(''); setCategory(''); setRelatedTo(''); setSubfolder(''); setSelectedFiles([]); setShowImageEditor(null);
    setExpiryDate(''); setExpiryAutoFilled(false); setAppointmentDateTime('');
  };

  // Merges every selected image into ONE multi-page PDF, entirely in the
  // browser (no server round-trip for the conversion itself), then
  // uploads the single resulting PDF through the exact same chunked
  // pipeline as everything else — so it appears, gets notified, and is
  // stored exactly like any other PDF document. With just one image
  // selected, this produces a normal single-page PDF, same as before.
  const handleConvertToPdfUpload = async () => {
    const images = selectedFiles.filter(isImageFile);
    if (images.length === 0) return;
    const errs: Record<string, string> = {};
    if (!docName.trim()) errs.docName = 'Document name is required.';
    if (!category)       errs.category = 'Please select a category.';
    if (!relatedTo)       errs.relatedTo = 'Please select who this is related to.';
    if (isAppointmentCategory && !appointmentDateTime) errs.appointmentDateTime = 'Appointment date & time is required.';
    if (Object.keys(errs).length) { setFormErrors(errs); return; }
    setFormErrors({});

    setConvertingToPdf(true);
    try {
      const pdfFile = images.length > 1
        ? await mergeImagesToPdf(images, docName)
        : await convertImageToPdf(images[0]);
      startVideoUpload({
        file: pdfFile,
        docName,
        category,
        relatedTo,
        section: activeSection,
        subfolder: subfolder.trim() || undefined,
        expiryDate: expiryDate || null,
        appointmentDateTime: isAppointmentCategory ? appointmentDateTime : null,
      });
      toast.success(
        images.length > 1
          ? `${images.length} images merged into one PDF — upload started, tracked at the bottom of your screen.`
          : `"${docName}" converted to PDF — upload started, tracked at the bottom of your screen.`
      );
      setDocName(''); setCategory(''); setRelatedTo(''); setSubfolder(''); setSelectedFiles([]); setShowImageEditor(null);
      setExpiryDate(''); setExpiryAutoFilled(false); setAppointmentDateTime('');
    } catch (err: any) {
      toast.error(err.message || 'Failed to convert image(s) to PDF.');
    } finally {
      setConvertingToPdf(false);
    }
  };

  const handleDelete = async (doc: DocMetadata) => {
    if (!canDelete) { toast.error('You do not have permission to delete documents.'); return; }
    if (!confirm(`Delete "${doc.docName}"? This cannot be undone.`)) return;

    // Optimistic removal — the document list only refreshes every 8s via
    // polling (see subscribeToFamilyDocs), so without this, a successful
    // delete could sit on screen for up to 8 more seconds, easily
    // mistaken for "delete isn't working". Rolled back below on failure.
    const previousDocs = docs;
    setDocs((prev) => prev.filter((d) => d.id !== doc.id));

    try {
      // Delete from Storage first, then Firestore metadata
      if (doc.storagePath) await deleteFamilyDoc(doc.storagePath, doc.driveAccountId);
      await deleteDocMetadata(doc.id!);
      toast.success(`"${doc.docName}" deleted.`);
    } catch (err: any) {
      setDocs(previousDocs); // roll back — it didn't actually delete
      toast.error(err.message || 'Delete failed.');
    }
  };

  // System Admin only — corrects a document filed under the wrong category
  const handleCategoryChange = async (doc: DocMetadata, newCategory: string) => {
    try {
      await updateDocCategory(doc.id!, newCategory);
      toast.success(`"${doc.docName}" moved to ${newCategory}.`);
    } catch (err: any) {
      toast.error(err.message || 'Failed to change category.');
    }
  };

  const handleOfflineToggle = async (doc: DocMetadata) => {
    const next = !doc.offlineAvailable;
    try {
      await updateDocOfflineAvailability(doc.id!, next);
      toast.success(
        next
          ? `"${doc.docName}" marked for offline access — each family member's device will cache it next time they're online.`
          : `"${doc.docName}" removed from offline access.`
      );
    } catch (err: any) {
      toast.error(err.message || 'Failed to update offline availability.');
    }
  };

  // Previously-used subfolder names within the CURRENT section only — lets
  // the form offer "choose or create" via a simple datalist, without a
  // separate API call, since docs is already scoped to what this member
  // can see. A subfolder used only in Personal never appears as a
  // suggestion while on the Others tab, and vice versa.
  const availableSubfolders = Array.from(
    new Set(
      docs
        .filter((d) => (d.section || 'personal') === activeSection && d.subfolder)
        .map((d) => d.subfolder as string)
    )
  ).sort();

  const filteredDocs = docs.filter((doc) => {
    if ((doc.section || 'personal') !== activeSection) return false;
    if (filterSubfolder !== 'All' && (doc.subfolder || '') !== filterSubfolder) return false;
    if (filterCategory !== 'All' && doc.category !== filterCategory) return false;
    if (filterRelated !== 'All' && doc.relatedTo !== filterRelated) return false;
    if (searchQuery && !doc.docName.toLowerCase().includes(searchQuery.toLowerCase())) return false;
    return true;
  });

  // Avoids a flash of "no access" for general members before their
  // permissions have finished loading — admins never need to wait for
  // this since their access is role-based, not permissions-based.
  // Waits for BOTH permissions and the sections list to genuinely finish
  // loading — these are two independent fetches, and being right about
  // one while the other is still pending was exactly what caused the
  // brief incorrect "No access yet" flash.
  const readyToCheckAccess = permissions !== null && sectionsLoaded;

  return (
    <AppShell>
      <div className="pb-20 md:pb-0 space-y-5">

        {/* Header */}
        <div>
          <h1 className="font-display text-3xl font-bold text-navy-700">Media/Files</h1>
          <p className="text-gray-500 font-body text-xs mt-1">
            📦 Google Drive · ⚡ Firestore real-time sync
          </p>
        </div>

        {readyToCheckAccess && visibleSections.length === 0 ? (
          <div className="text-center py-16 bg-white rounded-2xl shadow-card border border-gray-100">
            <div className="text-5xl mb-3">🔒</div>
            <p className="font-semibold text-gray-500">No access yet</p>
            <p className="text-sm text-gray-400 mt-1">Ask your family admin to enable a Media/Files section for your account.</p>
          </div>
        ) : (
        <>
        {/* Section switcher — only shown when a member has more than one
            section; someone with just one never sees a tab for anything
            they don't have access to at all. Renders one button per
            section this member can see, so an admin-added section shows
            up here automatically with no code change. */}
        {visibleSections.length > 1 && (
          <div className="flex gap-2 bg-gray-100 p-1 rounded-xl w-fit flex-wrap">
            {visibleSections.map((s) => (
              <button
                key={s.id}
                onClick={() => setActiveSection(s.name)}
                className={`px-4 py-2 rounded-lg text-sm font-semibold font-body transition-all capitalize
                  ${activeSection === s.name ? 'bg-white text-navy-700 shadow-sm' : 'text-gray-500 hover:text-navy-600'}`}
              >
                {s.icon} {s.name}
              </button>
            ))}
          </div>
        )}

        {!isOnline && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3">
            <p className="text-sm font-semibold font-body text-amber-700">📡 You&apos;re offline</p>
            <p className="text-xs text-amber-600 font-body mt-0.5">
              Showing documents cached on this device. Only files an admin marked &quot;available offline&quot; — and that this device already opened while connected — can be viewed right now. Uploading, editing, and deleting are unavailable until you&apos;re back online.
            </p>
          </div>
        )}

        {/* Upload panel — hidden for view-only members */}
        {canUpload && (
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
              <label className="block text-xs font-medium text-gray-700 mb-1 font-body">Category <span className="text-red-400">*</span></label>
              <select value={category} onChange={(e) => { setCategory(e.target.value); setFormErrors(f => ({...f, category:''})); }}
                className={`w-full px-3 py-2 rounded-xl border text-sm font-body outline-none transition-all
                  ${formErrors.category ? 'border-red-400 bg-red-50' : 'border-gray-200 focus:border-navy-500'}`}>
                <option value="" disabled>— Select a category —</option>
                {categories.map(c => <option key={c.id} value={c.name}>{c.icon} {c.name}</option>)}
              </select>
              {formErrors.category && <p className="text-red-500 text-xs mt-1">⚠️ {formErrors.category}</p>}
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1 font-body">Related To <span className="text-red-400">*</span></label>
              <select value={relatedTo} onChange={(e) => { setRelatedTo(e.target.value); setFormErrors(f => ({...f, relatedTo:''})); }}
                className={`w-full px-3 py-2 rounded-xl border text-sm font-body outline-none transition-all
                  ${formErrors.relatedTo ? 'border-red-400 bg-red-50' : 'border-gray-200 focus:border-navy-500'}`}>
                <option value="" disabled>— Select —</option>
                <option value="All">All</option>
                {memberNames.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
              {formErrors.relatedTo && <p className="text-red-500 text-xs mt-1">⚠️ {formErrors.relatedTo}</p>}
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1 font-body">
                Sub-folder <span className="text-gray-400 font-normal">(optional)</span>
              </label>
              <input
                type="text"
                list="subfolder-options"
                value={subfolder}
                onChange={(e) => setSubfolder(e.target.value)}
                placeholder={`e.g. Mayukh's documents`}
                maxLength={60}
                className="w-full px-3 py-2 rounded-xl border border-gray-200 text-sm font-body outline-none focus:border-navy-500"
              />
              <datalist id="subfolder-options">
                {availableSubfolders.map((sf) => <option key={sf} value={sf} />)}
              </datalist>
              <p className="text-xs text-gray-400 font-body mt-1">
                Groups documents within {activeSection} — pick an existing one or type a new name. Leave blank for no sub-folder.
              </p>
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
                <p className="text-xs text-emerald-600 font-body mt-1">✓ Auto-detected from the PDF — please verify it&apos;s correct.</p>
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
                  The uploader and &quot;Related To&quot; member get a confirmation now, and a reminder on the day.
                </p>
              </div>
            )}
          </div>

          {/* Dropzone — always shows the "add files" prompt; already-selected
              files are listed separately below so you can keep adding more */}
          <div {...getRootProps()}
            className={`border-2 border-dashed rounded-xl p-5 text-center cursor-pointer transition-colors mb-3
              ${isDragActive ? 'border-navy-500 bg-navy-50' : 'border-gray-200 hover:border-navy-300'}
              ${formErrors.file ? 'border-red-300 bg-red-50' : ''}`}>
            <input {...getInputProps()} />
            <div className="space-y-1">
              <div className="text-4xl">☁️</div>
              <p className="font-body text-sm text-gray-600">
                {isDragActive ? 'Drop your files here…' : selectedFiles.length > 0 ? 'Drag & drop, or click to add more files' : 'Drag & drop, or click to browse — select multiple at once'}
              </p>
              {isAppointmentCategory ? (
                <p className="text-xs text-emerald-600 font-body">📅 Optional for appointments — you can save just the date & time, with no file.</p>
              ) : (
                <>
                <p className="text-xs text-gray-400">PDF, DOCX, PPT/PPTX, XLS/XLSX, JPG, PNG, WEBP, MP4, MOV, WEBM · Max 10 GB per file</p>
                {/* iOS Safari prepares picked library items one at a time and
                    cancels the WHOLE pick if any single one fails (WebKit
                    WKFileUploadPanel _processPickerResults → failureBlock) —
                    e.g. an iCloud-only photo that can't download. The page
                    never receives anything, so it can't recover; smaller
                    picks limit the damage. Picks accumulate in the list. */}
                <p className="text-xs text-gray-400 sm:hidden">On iPhone, add large sets in batches (e.g. 50 at a time) — each pick adds to the list.</p>
                </>
              )}
            </div>
          </div>
          {formErrors.file && <p className="text-red-500 text-xs mb-2">⚠️ {formErrors.file}</p>}

          {/* Picker status — see pickerOpenedAt above */}
          {pickerOpenedAt !== null && (
            <div className="mb-3 flex items-start gap-2 rounded-xl border border-navy-100 bg-navy-50 px-3 py-2">
              <span className="text-lg shrink-0 animate-pulse">⏳</span>
              <div className="min-w-0 flex-1 font-body text-xs text-navy-700">
                <p className="font-semibold">
                  Waiting for your selected items… {Math.max(0, Math.round((pickerNow - pickerOpenedAt) / 1000))}s
                </p>
                <p className="text-gray-500 mt-0.5">
                  Your phone prepares each item before handing them over — about half a second per photo, longer for videos.
                  Keep this screen open.
                </p>
              </div>
              <button onClick={resetPickerStatus} className="text-gray-300 hover:text-gray-500 text-sm shrink-0" title="Dismiss">✕</button>
            </div>
          )}
          {pickerNothingReceived && (
            <div className="mb-3 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2">
              <span className="text-lg shrink-0">⚠️</span>
              <div className="min-w-0 flex-1 font-body text-xs text-red-700">
                <p className="font-semibold">Nothing was received from the picker.</p>
                <p className="mt-0.5">
                  If you tapped ✓, your phone cancelled the selection — iPhone drops the whole pick if any one item fails.
                  Please select again with fewer items (e.g. 50–100); each pick adds to the list. If you closed the picker yourself, ignore this.
                </p>
              </div>
              <button onClick={resetPickerStatus} className="text-red-300 hover:text-red-500 text-sm shrink-0" title="Dismiss">✕</button>
            </div>
          )}

          {/* Selected files list */}
          {selectedFiles.length > 0 && (
            <div className="mb-3 space-y-2">
              {selectedFiles.map((file, i) => (
                <div key={i}>
                  <div className="flex items-center gap-2 bg-gray-50 rounded-xl px-3 py-2">
                    <span className="text-lg shrink-0">📎</span>
                    <div className="min-w-0 flex-1">
                      <p className="font-body text-xs font-semibold text-navy-700 truncate">{file.name}</p>
                      <p className="text-[11px] text-gray-400">{inrFmt(file.size)}</p>
                    </div>
                    {isImageFile(file) && (
                      <button
                        onClick={() => setShowImageEditor(showImageEditor === i ? null : i)}
                        className="text-xs font-semibold font-body text-navy-600 hover:text-navy-800 shrink-0"
                        title="Crop / resize this image"
                      >
                        ✂️
                      </button>
                    )}
                    <button
                      onClick={() => removeSelectedFile(i)}
                      className="text-gray-300 hover:text-red-500 text-sm shrink-0"
                      title="Remove"
                    >
                      ✕
                    </button>
                  </div>
                  {showImageEditor === i && (
                    <div className="mt-2">
                      <ImageEditor
                        file={file}
                        onApply={(edited) => {
                          setSelectedFiles((prev) => prev.map((f, idx) => (idx === i ? edited : f)));
                          setShowImageEditor(null);
                          toast.success('Image updated.');
                        }}
                        onCancel={() => setShowImageEditor(null)}
                      />
                    </div>
                  )}
                </div>
              ))}
              {selectedFiles.length > 1 && (
                <p className="text-[11px] text-gray-400 font-body">
                  {selectedFiles.length} files selected — each uploads as its own document, unless you use &quot;Convert to PDF&quot; below to merge the images into one.
                </p>
              )}
            </div>
          )}

          {/* Same inline progress bar look as before — now driven by the
              chunked upload Context instead of blocking, synchronous
              state. Shows the most recent active upload; a floating
              version (AppShell) takes over once you navigate away from
              this page, since the upload keeps running in the background. */}
          {activeInlineUpload && (
            <div className="mb-3">
              <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                <div className="h-full bg-navy-500 rounded-full transition-all duration-200"
                  style={{ width: `${activeInlineUpload.percent}%` }} />
              </div>
              <p className="text-xs text-gray-400 font-body mt-1">
                {activeInlineUpload.status === 'finalizing'
                  ? 'Finalizing…'
                  : `Uploading to Google Drive… ${activeInlineUpload.percent}%`}
              </p>
            </div>
          )}

          <div className="flex gap-2">
            <button onClick={handleUpload}
              className="flex-1 py-2.5 bg-navy-700 text-white rounded-xl font-semibold font-body hover:bg-navy-900 transition-all disabled:opacity-50 text-sm">
              ⬆️ Upload to Google Drive
            </button>
            {selectedFiles.some(isImageFile) && (
              <button onClick={handleConvertToPdfUpload} disabled={convertingToPdf}
                className="flex-1 py-2.5 bg-white text-navy-700 border-2 border-navy-700 rounded-xl font-semibold font-body hover:bg-navy-50 transition-all disabled:opacity-50 text-sm">
                {convertingToPdf
                  ? '⏳ Converting…'
                  : selectedFiles.filter(isImageFile).length > 1
                    ? `📄 Merge ${selectedFiles.filter(isImageFile).length} Images to PDF & Upload`
                    : '📄 Convert to PDF & Upload'}
              </button>
            )}
          </div>
        </div>
        )}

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
            {availableSubfolders.length > 0 && (
              <select value={filterSubfolder} onChange={(e) => setFilterSubfolder(e.target.value)}
                className="px-3 py-2 rounded-xl border border-gray-200 text-sm font-body outline-none">
                <option value="All">All Sub-folders</option>
                {availableSubfolders.map(sf => <option key={sf} value={sf}>🗂️ {sf}</option>)}
              </select>
            )}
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
                  <div className="flex items-center gap-2">
                    <span className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full font-body font-medium ${getCategoryBadgeClass(c.color)}`}>
                      {c.icon} {c.name}
                    </span>
                    {c.excludeDefaultDrive && (
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-purple-100 text-purple-600 font-body font-medium" title="Never stored in Drive A">
                        🚫 Drive A
                      </span>
                    )}
                  </div>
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
                  placeholder="e.g. Passport"
                  className="sm:col-span-2 px-3 py-2 rounded-xl border border-gray-200 text-sm font-body outline-none focus:border-navy-500" />
                <div className="flex gap-1">
                  <input type="text" value={newCatIcon} onChange={(e) => setNewCatIcon(e.target.value)}
                    placeholder="📄"
                    maxLength={4}
                    className="w-full px-3 py-2 rounded-xl border border-gray-200 text-sm font-body outline-none focus:border-navy-500 text-center" />
                  <button
                    type="button"
                    onClick={handleSuggestIcon}
                    disabled={suggestingIcon || !newCatName.trim()}
                    title="Suggest an icon with AI, based on the category name"
                    className="px-2.5 rounded-xl border border-navy-200 text-navy-600 hover:bg-navy-50 transition-colors disabled:opacity-40 shrink-0 text-sm"
                  >
                    {suggestingIcon ? '…' : '✨'}
                  </button>
                </div>
                <select value={newCatColor} onChange={(e) => setNewCatColor(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-gray-200 text-sm font-body outline-none">
                  {CATEGORY_COLOR_KEYS.map(k => <option key={k} value={k}>{k}</option>)}
                </select>
              </div>
              <p className="text-[11px] text-gray-400 font-body mt-1">
                Type a name, then tap ✨ for an AI-suggested icon — e.g. &quot;Passport&quot; → 🛂 instead of a generic page icon.
              </p>
              <label className="flex items-center gap-2 mt-2.5 cursor-pointer">
                <input type="checkbox" checked={newCatExcludeDefault} onChange={(e) => setNewCatExcludeDefault(e.target.checked)}
                  className="rounded border-gray-300" />
                <span className="text-xs text-gray-600 font-body">
                  🚫 Never store this category in Drive A (always use a secondary connected drive)
                </span>
              </label>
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
                      {!acc.ok && canDisconnect && (
                        <p className="text-[11px] text-red-500 font-body mb-1.5">
                          ⚠️ Can&apos;t reach this account — its access may have expired. Try Reconnect below.
                        </p>
                      )}
                      <div className="h-1.5 bg-gray-200 rounded-full overflow-hidden mb-1.5">
                        <div
                          className={`h-full rounded-full transition-all ${pct > 90 ? 'bg-red-500' : pct > 70 ? 'bg-amber-400' : 'bg-emerald-500'}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="flex items-center gap-3">
                        {canDisconnect && (
                          <a
                            href={`/api/drive/oauth-start?reconnectId=${acc.id}`}
                            className="text-[11px] text-navy-600 hover:text-navy-800 font-body"
                          >
                            🔄 Reconnect
                          </a>
                        )}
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
              {docs.length === 0 ? 'Upload your first document here.' : 'Try adjusting your filters.'}
            </p>
          </div>
        ) : (
          <div>
            <p className="text-xs text-gray-400 font-body mb-3">
              Showing {filteredDocs.length} of {docs.length} document{docs.length !== 1 ? 's' : ''}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {filteredDocs.map(doc => (
                <DocCard key={doc.id} doc={doc} isAdmin={user?.role === 'admin'} isSystemAdmin={user?.name === 'Admin' && user?.role === 'admin'} canDownload={canDownload} canDelete={canDelete} isOnline={isOnline} categories={categories} onDelete={handleDelete} onCategoryChange={handleCategoryChange} onOfflineToggle={handleOfflineToggle} />
              ))}
            </div>
          </div>
        )}
        </>
        )}
      </div>
    </AppShell>
  );
}
