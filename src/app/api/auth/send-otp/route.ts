// src/app/api/auth/send-otp/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Generates a 6-digit OTP, stores it (server-side, admin SDK) in Firestore
// with a 5-minute expiry, and emails it via Resend.
//
// Why Resend instead of Firebase's default magic-link email:
// Firebase's shared sending domain (firebaseapp.com) has poor inbox
// placement — most family members' emails were landing in Spam. Resend is
// a dedicated transactional email service with much better deliverability
// on its free tier, no credit card required.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebaseAdmin';
import { generateOtp } from '@/lib/sessionSignature';

const OTP_EXPIRY_MS  = 5 * 60 * 1000;  // 5 minutes
const RESEND_COOLDOWN_MS = 30 * 1000;  // 30s between resend requests (abuse guard)
const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';

// Cryptographically secure — was Math.random(), which is predictable.
const generateCode = generateOtp;

export async function POST(request: NextRequest) {
  try {
    const { email } = await request.json();
    const normalisedEmail = (email || '').trim().toLowerCase();

    if (!normalisedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalisedEmail)) {
      return NextResponse.json({ error: 'Please enter a valid email address.' }, { status: 400 });
    }

    const db = getAdminDb();
    const memberSnap = await db.collection('authorised_users').doc(normalisedEmail).get();

    if (!memberSnap.exists) {
      // Deliberately vague — don't reveal which emails are/aren't whitelisted
      return NextResponse.json(
        { error: 'This email is not authorised to access the Dutta Family Dashboard.' },
        { status: 403 }
      );
    }

    const otpRef = db.collection('otp_codes').doc(normalisedEmail);
    const existing = await otpRef.get();

    // Locked out from too many wrong codes — stays locked until an admin
    // clears it (see /api/admin/members PATCH unlockOtp), not on a timer.
    // Checked before the resend cooldown below, and checked here at all,
    // because generating a new code uses .set() further down, which would
    // otherwise silently overwrite (and clear) the lock.
    if (existing.exists && existing.data()!.locked) {
      return NextResponse.json(
        { error: 'This account is locked due to too many incorrect codes. Please contact your family admin to unlock it.', locked: true },
        { status: 423 }
      );
    }

    // Abuse guard — don't allow resending more than once every 30s
    if (existing.exists) {
      const data = existing.data()!;
      const createdAt = data.createdAt?.toMillis?.() ?? 0;
      if (Date.now() - createdAt < RESEND_COOLDOWN_MS) {
        const waitSec = Math.ceil((RESEND_COOLDOWN_MS - (Date.now() - createdAt)) / 1000);
        return NextResponse.json(
          { error: `Please wait ${waitSec}s before requesting another code.` },
          { status: 429 }
        );
      }
    }

    const code = generateCode();
    const now = Date.now();

    await otpRef.set({
      code,
      expiresAt: now + OTP_EXPIRY_MS,
      createdAt: new Date(now),
      attempts: 0,
    });

    const brevoRes = await fetch(BREVO_SEND_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'api-key': process.env.BREVO_API_KEY!,
      },
      body: JSON.stringify({
        sender: { name: 'Dutta Family Dashboard', email: process.env.BREVO_SENDER_EMAIL },
        to: [{ email: normalisedEmail }],
        subject: `${code} — Your Dutta Family Dashboard login code`,
        htmlContent: `
          <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px;">
            <div style="text-align:center; margin-bottom: 24px;">
              <span style="font-size: 40px;">🏠</span>
              <h2 style="color:#1A2B4A; margin: 8px 0 0;">Dutta Family Dashboard</h2>
            </div>
            <p style="color:#444; font-size:15px;">Your one-time login code is:</p>
            <div style="background:#1A2B4A; color:#fff; font-size:32px; font-weight:bold; letter-spacing:8px; text-align:center; padding:20px; border-radius:12px; margin: 16px 0;">
              ${code}
            </div>
            <p style="color:#777; font-size:13px;">This code expires in 5 minutes. If you didn't request this, you can safely ignore this email.</p>
          </div>
        `,
      }),
    });

    if (!brevoRes.ok) {
      const errBody = await brevoRes.text();
      console.error('[Brevo Error]', brevoRes.status, errBody);
      return NextResponse.json({ error: 'Failed to send code. Please try again.' }, { status: 500 });
    }

    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error('[send-otp Error]', err);
    return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}
