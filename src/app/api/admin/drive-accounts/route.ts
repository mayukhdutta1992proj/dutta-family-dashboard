// src/app/api/admin/drive-accounts/route.ts
// Lists every connected Google Drive account (the original + any System
// Admin has added) along with their current live storage usage, for
// display in the Family page's admin panel. Viewing is available to any
// admin-role user; connecting new ones and disconnecting existing ones
// (see POST-less oauth-start and DELETE below) require System Admin.
//
// Display labels are simple sequential letters (Drive A, Drive B, ...) in
// connection order, rather than showing the underlying Google account's
// raw email — cleaner for the admin panel. The real identifying label
// (the account's email) is still returned as accountEmail for reference.

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { isAdminRequest, isSystemAdminRequest } from '@/lib/authGuard';
import { getStorageUsage, DEFAULT_ACCOUNT_ID, setForcedAccountOverride, getForcedAccountOverride } from '@/lib/googleDrive';

function letterLabel(index: number): string {
  // A, B, C ... Z, AA, AB ... (won't realistically be needed past a few)
  let n = index, label = '';
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `Drive ${label}`;
}

export async function GET(request: NextRequest) {
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  try {
    const db = getAdminDb();
    const snap = await db.collection('drive_accounts').orderBy('addedAt', 'asc').get();

    const rawAccounts = [
      { id: DEFAULT_ACCOUNT_ID, accountEmail: 'Original account' },
      ...snap.docs.map((doc) => ({ id: doc.id, accountEmail: doc.data().label as string })),
    ];

    const withUsage = await Promise.all(
      rawAccounts.map(async (acc, index) => {
        let usedBytes = 0, limitBytes = 0, ok = true;
        try {
          const usage = await getStorageUsage(acc.id);
          usedBytes = usage.usedBytes;
          limitBytes = usage.limitBytes;
        } catch (err) {
          console.warn(`[drive-accounts] Could not fetch usage for "${acc.id}"`, err);
          ok = false;
        }
        return { id: acc.id, label: letterLabel(index), accountEmail: acc.accountEmail, usedBytes, limitBytes, ok };
      })
    );

    return NextResponse.json({ accounts: withUsage, forcedAccountId: await getForcedAccountOverride() });
  } catch (err: any) {
    console.error('[drive-accounts GET Error]', err);
    return NextResponse.json({ error: 'Failed to load Drive accounts.' }, { status: 500 });
  }
}

// PATCH — set or clear the "force next upload to this account" testing
// override. System Admin only. Pass accountId: null to clear it (return
// to normal automatic quota-based selection).
export async function PATCH(request: NextRequest) {
  if (!(await isSystemAdminRequest(request))) {
    return NextResponse.json(
      { error: 'Only the system Admin account can set the testing override.' },
      { status: 403 }
    );
  }
  try {
    const { accountId } = await request.json();
    await setForcedAccountOverride(accountId || null);
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[drive-accounts PATCH Error]', err);
    return NextResponse.json({ error: 'Failed to update override.' }, { status: 500 });
  }
}

// DELETE — disconnect a Drive account. System Admin only, and only allowed
// if no documents currently reference it — this prevents ever breaking an
// existing family document's Download/Delete by removing the credentials
// it depends on. The original account can never be disconnected (it's the
// foundation the app was set up with).
export async function DELETE(request: NextRequest) {
  if (!(await isSystemAdminRequest(request))) {
    return NextResponse.json(
      { error: 'Only the system Admin account can disconnect a Drive account.' },
      { status: 403 }
    );
  }
  try {
    const { accountId } = await request.json();
    if (!accountId) {
      return NextResponse.json({ error: 'accountId is required.' }, { status: 400 });
    }
    if (accountId === DEFAULT_ACCOUNT_ID) {
      return NextResponse.json({ error: 'The original Drive account cannot be disconnected.' }, { status: 400 });
    }

    const db = getAdminDb();

    const docsUsingAccount = await db.collection('family_docs')
      .where('driveAccountId', '==', accountId)
      .limit(1)
      .get();

    if (!docsUsingAccount.empty) {
      return NextResponse.json(
        { error: 'This drive still has documents stored in it. Move or delete them first, then disconnect.' },
        { status: 400 }
      );
    }

    await db.collection('drive_accounts').doc(accountId).delete();
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[drive-accounts DELETE Error]', err);
    return NextResponse.json({ error: 'Failed to disconnect Drive account.' }, { status: 500 });
  }
}
