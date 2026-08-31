// src/app/api/admin/members/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Manages the family member whitelist (who can log in) directly from Firestore,
// so Admin/Mayukh can add or remove members without touching code or redeploying.
//
// Collection: authorised_users/{emailLowercased}
//   { name, email, role, addedAt, addedBy, sessionDurationHours }
//
// sessionDurationHours controls how long that member stays logged in before
// needing to re-authenticate (default 24h if unset). Only the hardcoded
// System Admin login can set or change it — see PATCH below and
// isSystemAdminRequest in authGuard.ts.
//
// GET/POST/DELETE require any admin session (isAdminRequest — Mayukh's OTP
// admin account included). PATCH (session duration) requires the stricter
// isSystemAdminRequest.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { isAdminRequest, isSystemAdminRequest, getSessionUser, getRequestPermissions } from '@/lib/authGuard';
import { effectivePermissions, DocAccessLevel } from '@/lib/permissions';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_SESSION_HOURS = 24;

// GET — list all members
export async function GET(request: NextRequest) {
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  try {
    // A non-Personal admin should never even know who has Personal access
    // — not just be blocked from the documents themselves. Determine the
    // viewer's own standing first, so members with Personal access can be
    // stripped from the response entirely for them.
    const viewerSessionUser = await getSessionUser(request);
    const viewerPerms = await getRequestPermissions(request);
    const viewerIsRestrictedAdmin = viewerSessionUser?.role === 'admin' && viewerPerms?.adminPersonalAccess === false;

    const db = getAdminDb();
    const snap = await db.collection('authorised_users').orderBy('addedAt', 'asc').get();
    const members = await Promise.all(snap.docs.map(async (doc): Promise<any> => {
      const data = doc.data();

      // Check whether this member is currently locked out from too many
      // wrong OTP attempts — lets System Admin see and clear it manually
      // instead of the member having to wait out the (short) auto-expiry.
      let isLockedOut = false;
      try {
        const otpSnap = await db.collection('otp_codes').doc(doc.id).get();
        if (otpSnap.exists && otpSnap.data()!.locked) {
          isLockedOut = true;
        }
      } catch {
        // Non-critical — just means the lockout badge won't show for this member
      }

      return {
        id: doc.id,
        ...data,
        sessionDurationHours: typeof data.sessionDurationHours === 'number' ? data.sessionDurationHours : DEFAULT_SESSION_HOURS,
        permissions: effectivePermissions(data.role, data.permissions || {}),
        addedAt: data.addedAt?.toDate?.().toISOString() || null,
        isLockedOut,
      };
    }));

    // Strip out anyone with Personal access (general members granted it,
    // or admins who ARE Personal admins) when the viewer themselves is a
    // non-Personal admin.
    const visibleMembers = viewerIsRestrictedAdmin
      ? members.filter((m: any) => {
          const hasPersonal = m.role === 'admin' ? m.permissions.adminPersonalAccess : m.permissions.sectionAccess.includes('personal');
          return !hasPersonal;
        })
      : members;

    return NextResponse.json({ members: visibleMembers });
  } catch (err: any) {
    console.error('[members GET Error]', err);
    return NextResponse.json({ error: 'Failed to load members.' }, { status: 500 });
  }
}

// POST — add a new member
export async function POST(request: NextRequest) {
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  try {
    const { name, email, role, addedBy, sessionDurationHours, adminPersonalAccess } = await request.json();
    const normalisedEmail = (email || '').trim().toLowerCase();
    const trimmedName = (name || '').trim();

    if (!trimmedName) {
      return NextResponse.json({ error: 'Name is required.' }, { status: 400 });
    }
    if (!normalisedEmail || !EMAIL_RE.test(normalisedEmail)) {
      return NextResponse.json({ error: 'Please enter a valid email address.' }, { status: 400 });
    }
    if (role !== 'admin' && role !== 'general') {
      return NextResponse.json({ error: 'Role must be admin or general.' }, { status: 400 });
    }

    const db = getAdminDb();
    const ref = db.collection('authorised_users').doc(normalisedEmail);
    const existing = await ref.get();
    if (existing.exists) {
      return NextResponse.json({ error: 'This email is already a member.' }, { status: 409 });
    }

    // A custom initial session duration can only be set by the System
    // Admin — anyone else adding a member gets the default, regardless of
    // what they pass in the request body.
    const isSystemAdmin = await isSystemAdminRequest(request);
    const validDuration = typeof sessionDurationHours === 'number' && sessionDurationHours > 0;
    const finalDuration = isSystemAdmin && validDuration ? sessionDurationHours : DEFAULT_SESSION_HOURS;

    // Whether the CREATOR themselves has Personal access — only System
    // Admin or an admin who already has Personal access can grant it to
    // someone new. A non-Personal admin can still create members and
    // admins, just never with Personal access, regardless of what they
    // request — you can't hand out access you don't have yourself.
    const creatorPerms = await getRequestPermissions(request);
    const creatorHasPersonalAccess = isSystemAdmin || creatorPerms?.adminPersonalAccess === true;

    await ref.set({
      name: trimmedName,
      email: normalisedEmail,
      role,
      addedAt: new Date(),
      addedBy: addedBy || 'Admin',
      sessionDurationHours: finalDuration,
      ...(role === 'admin'
        ? { permissions: { adminPersonalAccess: creatorHasPersonalAccess ? adminPersonalAccess !== false : false } }
        // New general members: Personal off, Others on by default —
        // matches DEFAULT_PERMISSIONS, made explicit here so it's not
        // just an implicit fallback. A non-Personal admin creating a
        // general member can never grant Personal at creation either,
        // since this is always the starting point regardless of who
        // creates them — Personal is only ever granted afterward, by
        // someone who has the standing to do so (enforced in PATCH).
        : { permissions: { sectionAccess: ['others'] } }),
    });

    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[members POST Error]', err);
    return NextResponse.json({ error: 'Failed to add member.' }, { status: 500 });
  }
}

// PATCH — update a member's settings. Field-level gating:
//   • sessionDurationHours → System Admin only (most sensitive)
//   • permissions (docAccess, travelAiChat, ...) → any admin-role member
export async function PATCH(request: NextRequest) {
  const isAdmin = await isAdminRequest(request);
  if (!isAdmin) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  try {
    const body = await request.json();
    const { email, sessionDurationHours, permissions, unlockOtp, forceLogout } = body;
    const normalisedEmail = (email || '').trim().toLowerCase();

    if (!normalisedEmail) {
      return NextResponse.json({ error: 'Email is required.' }, { status: 400 });
    }

    const db = getAdminDb();
    const ref = db.collection('authorised_users').doc(normalisedEmail);
    const snap = await ref.get();
    if (!snap.exists) {
      return NextResponse.json({ error: 'Member not found.' }, { status: 404 });
    }

    let didUnlock = false;

    // Unlock a member locked out from too many wrong OTP attempts — any
    // admin can do this. Clears the lock and resets their attempt count,
    // so their very next code entry gets a full fresh set of 3 tries,
    // without waiting out the (normally short) auto-expiry.
    if (unlockOtp) {
      const otpRef = db.collection('otp_codes').doc(normalisedEmail);
      const otpSnap = await otpRef.get();
      if (otpSnap.exists) {
        await otpRef.update({ attempts: 0, locked: false });
      }
      didUnlock = true;
    }

    const updates: Record<string, any> = {};

    // Force logout — any admin can do this. Invalidates whatever session
    // this member currently has active (on any device), without removing
    // their account or changing any of their access settings — they can
    // simply log back in right away. Distinct from Remove (which revokes
    // access entirely) and from Unlock (which is about OTP attempts, not
    // an active session).
    if (forceLogout) {
      updates.forceLogoutAfter = Date.now();
    }

    // Session duration — restricted to the hardcoded System Admin only.
    if (sessionDurationHours !== undefined) {
      if (!(await isSystemAdminRequest(request))) {
        return NextResponse.json(
          { error: 'Only the system Admin account can change session durations.' },
          { status: 403 }
        );
      }
      if (typeof sessionDurationHours !== 'number' || sessionDurationHours <= 0) {
        return NextResponse.json({ error: 'Please provide a valid session duration in hours.' }, { status: 400 });
      }
      updates.sessionDurationHours = sessionDurationHours;
    }

    // Permissions — any admin can change these.
    if (permissions !== undefined) {
      const validLevels: DocAccessLevel[] = ['view', 'edit', 'full'];
      const existing = snap.data()!.permissions || {};
      const merged = { ...existing };
      if (permissions.docAccess !== undefined) {
        if (!validLevels.includes(permissions.docAccess)) {
          return NextResponse.json({ error: 'Invalid document access level.' }, { status: 400 });
        }
        merged.docAccess = permissions.docAccess;
      }
      if (permissions.travelAiChat !== undefined) {
        merged.travelAiChat = !!permissions.travelAiChat;
      }
      if (permissions.sectionAccess !== undefined) {
        if (!Array.isArray(permissions.sectionAccess) || !permissions.sectionAccess.every((s: any) => typeof s === 'string')) {
          return NextResponse.json({ error: 'Invalid section access list.' }, { status: 400 });
        }
        // Can't grant Personal access to someone else if you don't have
        // it yourself — same rule as creating a new Personal admin. Only
        // blocks ADDING "personal" to the list; removing it (or leaving
        // it unchanged) is always fine.
        if (permissions.sectionAccess.includes('personal')) {
          const actorIsSystemAdmin = await isSystemAdminRequest(request);
          const actorPerms = await getRequestPermissions(request);
          const actorHasPersonalAccess = actorIsSystemAdmin || actorPerms?.adminPersonalAccess === true;
          if (!actorHasPersonalAccess) {
            return NextResponse.json({ error: 'You do not have Personal access yourself, so you cannot grant it to someone else.' }, { status: 403 });
          }
        }
        merged.sectionAccess = permissions.sectionAccess;
      }
      // Whether an admin has access to the Personal section — restricted
      // to System Admin specifically, since this controls a privilege
      // OTHER admins have, not just the caller's own settings. This is
      // deliberately more restrictive than the rest of this block.
      if (permissions.adminPersonalAccess !== undefined) {
        if (!(await isSystemAdminRequest(request))) {
          return NextResponse.json(
            { error: 'Only the system Admin account can change an admin\'s Personal section access.' },
            { status: 403 }
          );
        }
        merged.adminPersonalAccess = !!permissions.adminPersonalAccess;
      }
      // Investment Horizon access — System Admin ONLY, to grant or to revoke.
      //
      // 🔴 Deliberately stricter than the Personal-access rule above, which
      // lets any Personal-access admin pass their own privilege on. This one
      // cannot be delegated: an admin who HAS investments access still cannot
      // give it to anyone else, so the set of people who can see the household's
      // whole investment position only ever changes by the System Admin's hand.
      if (permissions.investmentsAccess !== undefined) {
        if (!(await isSystemAdminRequest(request))) {
          return NextResponse.json(
            { error: 'Only the system Admin account can grant or revoke Investment Horizon access.' },
            { status: 403 },
          );
        }
        merged.investmentsAccess = !!permissions.investmentsAccess;
      }
      updates.permissions = merged;
    }

    if (Object.keys(updates).length === 0 && !didUnlock) {
      return NextResponse.json({ error: 'Nothing to update.' }, { status: 400 });
    }

    if (Object.keys(updates).length > 0) {
      await ref.update(updates);
    }

    // Takes effect on the member's next request within a few minutes (the
    // same short revocation/permission cache), no forced logout needed.
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[members PATCH Error]', err);
    return NextResponse.json({ error: 'Failed to update session duration.' }, { status: 500 });
  }
}

// DELETE — remove a member
export async function DELETE(request: NextRequest) {
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  try {
    const { email } = await request.json();
    const normalisedEmail = (email || '').trim().toLowerCase();
    if (!normalisedEmail) {
      return NextResponse.json({ error: 'Email is required.' }, { status: 400 });
    }

    const db = getAdminDb();

    // Safety: never allow removing the last remaining admin-role member.
    // (The hardcoded Admin/Admin login is a separate fallback, but this
    // avoids leaving the family with zero email-based admin access.)
    const targetRef = db.collection('authorised_users').doc(normalisedEmail);
    const targetSnap = await targetRef.get();
    if (!targetSnap.exists) {
      return NextResponse.json({ error: 'Member not found.' }, { status: 404 });
    }
    if (targetSnap.data()?.role === 'admin') {
      const adminsSnap = await db.collection('authorised_users').where('role', '==', 'admin').get();
      if (adminsSnap.size <= 1) {
        return NextResponse.json(
          { error: 'Cannot remove the last admin. Add another admin first.' },
          { status: 400 }
        );
      }
    }

    await targetRef.delete();
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[members DELETE Error]', err);
    return NextResponse.json({ error: 'Failed to remove member.' }, { status: 500 });
  }
}
