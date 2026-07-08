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

// The full permissions shape stored on each member (authorised_users doc).
export interface MemberPermissions {
  docAccess: DocAccessLevel;
  travelAiChat: boolean; // access to the Gemini AI travel assistant
}

// Sensible defaults applied to any member who has no explicit permissions
// set yet (e.g. members created before this feature existed). Mirrors the
// app's prior behavior: everyone could view/download/upload, only admins
// could delete, and everyone could use the AI travel chat.
export const DEFAULT_PERMISSIONS: MemberPermissions = {
  docAccess: 'edit',
  travelAiChat: true,
};

// Admin-role members implicitly get full access regardless of stored
// values — an admin is never restricted by these member-level controls.
export function effectivePermissions(role: string, stored?: Partial<MemberPermissions>): MemberPermissions {
  if (role === 'admin') {
    return { docAccess: 'full', travelAiChat: true };
  }
  return {
    docAccess: stored?.docAccess ?? DEFAULT_PERMISSIONS.docAccess,
    travelAiChat: stored?.travelAiChat ?? DEFAULT_PERMISSIONS.travelAiChat,
  };
}

// Capability helpers — used by API routes to enforce, and by the UI to
// decide what to show. Keeping the mapping here (not scattered) means the
// rules stay consistent everywhere.
export function canView(p: MemberPermissions): boolean   { return true; } // any access level can view
export function canDownload(p: MemberPermissions): boolean { return p.docAccess === 'edit' || p.docAccess === 'full'; }
export function canUpload(p: MemberPermissions): boolean   { return p.docAccess === 'edit' || p.docAccess === 'full'; }
export function canDelete(p: MemberPermissions): boolean   { return p.docAccess === 'full'; }
