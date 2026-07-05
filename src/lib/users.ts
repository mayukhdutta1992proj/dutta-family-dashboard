// src/lib/users.ts
// ============================================================
// The authorised-users EMAIL WHITELIST used to live here as a hardcoded
// map. It now lives in Firestore (collection: authorised_users), managed
// live from the Members page (/members) — see:
//   src/app/api/admin/members/route.ts   (add/remove/list)
//   src/app/api/auth/send-otp/route.ts   (login-time lookup)
//   scripts/seed-members.js              (one-time initial seed)
// This file now only holds static config unrelated to that whitelist.
// ============================================================

export type UserRole = 'admin' | 'general';

// Display-only reference — actual admin credential check happens
// server-side in src/app/api/auth/admin-login/route.ts (ADMIN_USERNAME /
// ADMIN_PASSWORD env vars, never exposed to the browser).
export const ADMIN_ACCOUNT = {
  name: 'Admin',
  role: 'admin' as UserRole,
};

// Family member names for dropdowns are now fetched live from Firestore
// via /api/members/names, so adding/removing a member (Members page)
// immediately reflects everywhere — no hardcoded list to keep in sync.

// Document categories live in Firestore (collection: doc_categories) —
// managed live from the Family page (Admin only). See:
//   src/app/api/admin/categories/route.ts   (add/remove/list)
//   scripts/seed-categories.js              (one-time initial seed)

// Check if user has admin access
export function isAdmin(role: UserRole): boolean {
  return role === 'admin';
}
