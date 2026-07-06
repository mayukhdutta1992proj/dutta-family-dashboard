// src/app/api/admin/categories/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Manages the Family document category list (Mediclaim, Prescription, etc.)
// from Firestore instead of hardcoded code, so Admin/Mayukh can add, edit,
// or remove categories from the Family page without a redeploy.
//
// Collection: doc_categories/{autoId}
//   { name, icon, color, driveFolder, createdAt }
//
// Any authenticated member can read (needed for the upload/filter dropdowns).
// Only admin can add or remove.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { isAuthenticatedRequest, isAdminRequest } from '@/lib/authGuard';

export async function GET(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  try {
    const db = getAdminDb();
    const snap = await db.collection('doc_categories').orderBy('createdAt', 'asc').get();
    const categories = snap.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        ...data,
        createdAt: data.createdAt?.toDate?.().toISOString() || null,
      };
    });
    return NextResponse.json({ categories });
  } catch (err: any) {
    console.error('[categories GET Error]', err);
    return NextResponse.json({ error: 'Failed to load categories.' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  try {
    const { name, icon, color, driveFolder, excludeDefaultDrive } = await request.json();
    const trimmedName = (name || '').trim();

    if (!trimmedName) {
      return NextResponse.json({ error: 'Category name is required.' }, { status: 400 });
    }

    const db = getAdminDb();

    // Prevent duplicate category names (case-insensitive)
    const existing = await db.collection('doc_categories').get();
    const dup = existing.docs.some((d) => d.data().name.toLowerCase() === trimmedName.toLowerCase());
    if (dup) {
      return NextResponse.json({ error: 'A category with this name already exists.' }, { status: 409 });
    }

    const ref = await db.collection('doc_categories').add({
      name: trimmedName,
      icon: icon || '📄',
      color: color || 'gray',
      driveFolder: (driveFolder || trimmedName).replace(/[^a-zA-Z0-9 _-]/g, ''),
      // When true, documents in this category are never stored in the
      // original Drive account (Drive A) — always routed to a secondary
      // connected account. Used for Photos/Videos, and any future
      // category with the same requirement.
      excludeDefaultDrive: !!excludeDefaultDrive,
      createdAt: new Date(),
    });

    return NextResponse.json({ ok: true, id: ref.id });
  } catch (err: any) {
    console.error('[categories POST Error]', err);
    return NextResponse.json({ error: 'Failed to add category.' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  try {
    const { id } = await request.json();
    if (!id) return NextResponse.json({ error: 'Category id is required.' }, { status: 400 });

    const db = getAdminDb();

    // Safety: never allow removing the last remaining category
    const all = await db.collection('doc_categories').get();
    if (all.size <= 1) {
      return NextResponse.json(
        { error: 'Cannot remove the last category. Add another one first.' },
        { status: 400 }
      );
    }

    await db.collection('doc_categories').doc(id).delete();
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[categories DELETE Error]', err);
    return NextResponse.json({ error: 'Failed to remove category.' }, { status: 500 });
  }
}
