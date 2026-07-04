// src/app/api/admin/members/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Manages the family member whitelist (who can log in) directly from Firestore,
// so Admin/Mayukh can add or remove members without touching code or redeploying.
//
// Collection: authorised_users/{emailLowercased}
//   { name, email, role, addedAt, addedBy }
//
// All endpoints require an admin session cookie (checked server-side —
// middleware does not run on /api/* routes).
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { isAdminRequest } from '@/lib/authGuard';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// GET — list all members
export async function GET(request: NextRequest) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  try {
    const db = getAdminDb();
    const snap = await db.collection('authorised_users').orderBy('addedAt', 'asc').get();
    const members = snap.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        ...data,
        addedAt: data.addedAt?.toDate?.().toISOString() || null,
      };
    });
    return NextResponse.json({ members });
  } catch (err: any) {
    console.error('[members GET Error]', err);
    return NextResponse.json({ error: 'Failed to load members.' }, { status: 500 });
  }
}

// POST — add a new member
export async function POST(request: NextRequest) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  try {
    const { name, email, role, addedBy } = await request.json();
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

    await ref.set({
      name: trimmedName,
      email: normalisedEmail,
      role,
      addedAt: new Date(),
      addedBy: addedBy || 'Admin',
    });

    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[members POST Error]', err);
    return NextResponse.json({ error: 'Failed to add member.' }, { status: 500 });
  }
}

// DELETE — remove a member
export async function DELETE(request: NextRequest) {
  if (!isAdminRequest(request)) {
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
