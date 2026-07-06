// src/lib/documentNotify.ts
// ─────────────────────────────────────────────────────────────────────────────
// Shared "new document uploaded" notification logic — used by both the
// regular family-docs POST route and the chunked upload pipeline's
// finalize step, so every upload path notifies the same people the same
// way regardless of which pipeline actually carried the file.
// ─────────────────────────────────────────────────────────────────────────────

import { getAdminDb } from './firebaseAdmin';
import { sendEmail, emailWrapper } from './email';

export async function notifyFamilyOfUpload(params: {
  docName: string; category: string; relatedTo: string; uploaderName: string;
}) {
  const db = getAdminDb();
  const snap = await db.collection('authorised_users').get();
  const allMembers = snap.docs.map((d) => d.data() as { name: string; role: string; email: string });

  // Build the set of member NAMES who should be notified:
  //  - "All"-related doc      → every member (uploader included)
  //  - self/other-related doc → uploader + the related member + any admin(s),
  //                              so the admin always stays in the loop
  const targetNames = new Set<string>();
  targetNames.add(params.uploaderName);

  if (params.relatedTo === 'All') {
    allMembers.forEach((m) => targetNames.add(m.name));
  } else {
    targetNames.add(params.relatedTo);
    allMembers.filter((m) => m.role === 'admin').forEach((m) => targetNames.add(m.name));
  }

  // Resolve names → member records, then dedupe by EMAIL (the true delivery
  // key) so nobody ever receives two copies of the same notification.
  const seenEmails = new Set<string>();
  const recipients: { name: string; email: string }[] = [];
  for (const name of targetNames) {
    const member = allMembers.find((m) => m.name === name);
    if (member && !seenEmails.has(member.email)) {
      seenEmails.add(member.email);
      recipients.push(member);
    }
  }
  if (recipients.length === 0) return;

  const relatedLabel = params.relatedTo === 'All' ? 'the whole family' : params.relatedTo;
  const html = emailWrapper('New Document Uploaded', `
    <p style="color:#444; font-size:15px; text-align:center;">
      <strong>${params.uploaderName}</strong> uploaded a new document related to <strong>${relatedLabel}</strong>.
    </p>
    <div style="background:#F5F7FA; border-radius:12px; padding:16px; margin:16px 0; text-align:center;">
      <p style="margin:0; font-size:16px; font-weight:bold; color:#1A2B4A;">📄 ${params.docName}</p>
      <p style="margin:4px 0 0; font-size:13px; color:#777;">Category: ${params.category}</p>
    </div>
    <p style="color:#777; font-size:13px; text-align:center;">
      Log in to the dashboard to view or download it.
    </p>
  `);

  await Promise.all(
    recipients.map((m) =>
      sendEmail({
        to: m.email,
        subject: `📄 New document uploaded: ${params.docName}`,
        html,
      })
    )
  );
}
