// src/lib/permissions.ts
// ─────────────────────────────────────────────────────────────────────────────
// Central definition of per-member permissions (capabilities). This is the
// single source of truth — the Access Control panel reads these definitions
// to render its UI, and the API routes read a member's stored values to
// enforce them.
//
// TO ADD A NEW CONTROL LATER: add one entry to CAPABILITY_DEFS below and,
// if it gates a server action, one check in the relevant API route. The
// Access Control UI picks it up automatically — no other UI wiring needed.
// ─────────────────────────────────────────────────────────────────────────────

// Document access is a single tiered level rather than separate toggles,
// so it reads cleanly in the UI and can't be set to nonsensical
// combinations (e.g. delete without view).
export type DocAccessLevel = 'view' | 'edit' | 'full';

export const DOC_ACCESS_LEVELS: { value: DocAccessLevel; label: string; description: string }[] = [
  { value: 'view', label: 'View only',        description: 'Can view documents, but not download, upload, or delete.' },
  { value: 'edit', label: 'Edit',             description: 'Can view, download, and upload documents.' },
  { value: 'full', label: 'Full (edit + delete)', description: 'Everything in Edit, plus deleting documents.' },
];

// Media/Files sections are a dynamic, admin-manageable list (like
// categories) — not a fixed pair. Each one gets its own entirely separate
// Google Drive folder, so a document in one section can never appear in
// another. Which section(s) a member can even SEE (not just use) is
// admin-controlled, independent of docAccess above. See
// /api/admin/media-sections for how the list itself is managed.
export type MediaSection = string;

// The full permissions shape stored on each member (authorised_users doc).
export interface MemberPermissions {
  docAccess: DocAccessLevel;
  travelAiChat: boolean; // access to the Gemini AI travel assistant
  sectionAccess: string[]; // names of the Media/Files sections this member can see
  // Admin-only: whether THIS admin has access to the Personal section.
  // Chosen when the admin is created ("Personal admin" vs "non-Personal
  // admin"), editable later by System Admin only. Defaults to true so
  // every admin created before this distinction existed is unaffected.
  // Meaningless for general members — their Personal access is governed
  // by sectionAccess like any other section.
  adminPersonalAccess: boolean;
}

// Sensible defaults applied to any member who has no explicit permissions
// set yet (e.g. members created before this feature existed). Mirrors the
// app's prior behavior for docAccess/travelAiChat. Defaults to just
// "Others" — the more open of the two original sections, matching how
// the single "Family" page worked for everyone before the split existed.
// "Personal" (or any other section an admin later adds) requires an
// explicit grant.
export const DEFAULT_PERMISSIONS: MemberPermissions = {
  docAccess: 'edit',
  travelAiChat: true,
  sectionAccess: ['others'],
  adminPersonalAccess: true, // meaningless for general members, but required by the shared type
};

// Reads a member's section access, transparently upgrading the OLD
// canViewPersonal/canViewOthers boolean pair (from before sections became
// a dynamic list) into the new array format — so existing member records
// keep working correctly with no forced migration step required.
function readSectionAccess(stored?: Record<string, any>): string[] {
  if (!stored) return DEFAULT_PERMISSIONS.sectionAccess;
  if (Array.isArray(stored.sectionAccess)) return stored.sectionAccess;
  if (stored.canViewPersonal !== undefined || stored.canViewOthers !== undefined) {
    const upgraded: string[] = [];
    if (stored.canViewPersonal) upgraded.push('personal');
    if (stored.canViewOthers) upgraded.push('others');
    return upgraded;
  }
  return DEFAULT_PERMISSIONS.sectionAccess;
}

// The Personal section's identifier — used specifically to gate the
// admin-level Personal restriction below.
export const PERSONAL_SECTION_NAME = 'personal';

// Admin-role members implicitly get full access regardless of stored
// values — an admin is never restricted by these member-level controls,
// with ONE deliberate exception: Personal section access, which can be
// restricted per-admin (see adminPersonalAccess above and canViewSection
// below). For every OTHER section, the "admin sees everything" bypass
// happens in canViewSection (checked against the LIVE section list), not
// by enumerating names here — that's what makes a newly-added section
// automatically visible to admins with no extra step.
export function effectivePermissions(role: string, stored?: Partial<MemberPermissions>): MemberPermissions {
  if (role === 'admin') {
    return {
      docAccess: 'full',
      travelAiChat: true,
      sectionAccess: [], // unused for admins on non-Personal sections — see canViewSection
      adminPersonalAccess: stored?.adminPersonalAccess ?? true,
    };
  }
  return {
    docAccess: stored?.docAccess ?? DEFAULT_PERMISSIONS.docAccess,
    travelAiChat: stored?.travelAiChat ?? DEFAULT_PERMISSIONS.travelAiChat,
    sectionAccess: readSectionAccess(stored as Record<string, any>),
    adminPersonalAccess: true, // meaningless for general members
  };
}

// Capability helpers — used by API routes to enforce, and by the UI to
// decide what to show. Keeping the mapping here (not scattered) means the
// rules stay consistent everywhere.
export function canView(p: MemberPermissions): boolean   { return true; } // any access level can view
export function canDownload(p: MemberPermissions): boolean { return p.docAccess === 'edit' || p.docAccess === 'full'; }
export function canUpload(p: MemberPermissions): boolean   { return p.docAccess === 'edit' || p.docAccess === 'full'; }
export function canDelete(p: MemberPermissions): boolean   { return p.docAccess === 'full'; }

// Admins automatically see EVERY section, including ones added after they
// were last checked — this is what makes "add new sections automatically
// for Admin members" work with no per-admin toggling required. The one
// exception is Personal specifically: a "non-Personal admin" is denied
// even though they're an admin everywhere else.
export function canViewSection(role: string, p: MemberPermissions, section: MediaSection): boolean {
  if (role === 'admin') {
    if (section === PERSONAL_SECTION_NAME) return p.adminPersonalAccess;
    return true;
  }
  return p.sectionAccess.includes(section);
}

// Convenience wrapper around canViewSection specifically for the Personal
// section — used to gate features that are restricted to Personal-access
// identities as a WHOLE (not just the Personal Media/Files section itself),
// e.g. the Finance and Travel pages. Works identically for admins (checked
// against adminPersonalAccess) and general members (checked against
// sectionAccess) since canViewSection already handles both cases.
export function hasPersonalAccess(role: string, p: MemberPermissions): boolean {
  return canViewSection(role, p, PERSONAL_SECTION_NAME);
}
