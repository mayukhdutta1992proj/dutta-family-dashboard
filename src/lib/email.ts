// src/lib/email.ts
// Shared Brevo email helper — used for OTP login codes and notifications.

const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';

export async function sendEmail(opts: {
  to: string;
  subject: string;
  html: string;
}): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(BREVO_SEND_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'api-key': process.env.BREVO_API_KEY!,
      },
      body: JSON.stringify({
        sender: { name: 'Dutta Family Dashboard', email: process.env.BREVO_SENDER_EMAIL },
        to: [{ email: opts.to }],
        subject: opts.subject,
        htmlContent: opts.html,
      }),
    });

    if (!res.ok) {
      const errBody = await res.text();
      console.error('[Brevo Error]', res.status, errBody);
      return { ok: false, error: errBody };
    }
    return { ok: true };
  } catch (err: any) {
    console.error('[sendEmail Error]', err);
    return { ok: false, error: err.message };
  }
}

export function emailWrapper(title: string, bodyHtml: string): string {
  return `
    <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px;">
      <div style="text-align:center; margin-bottom: 24px;">
        <span style="font-size: 40px;">🏠</span>
        <h2 style="color:#1A2B4A; margin: 8px 0 0;">${title}</h2>
      </div>
      ${bodyHtml}
    </div>
  `;
}
