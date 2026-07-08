// src/app/api/admin/categories/suggest-icon/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Suggests a fitting emoji icon for a new document category name, using
// Google Gemini's free API tier (same one already used for the Travel AI
// assistant — no additional cost). E.g. "Passport" → 🛂, not a generic
// page icon.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { isAdminRequest } from '@/lib/authGuard';

const GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

// A small safety net if Gemini ever returns something unexpected
// (multiple characters, plain text, etc.)
const FALLBACK_ICON = '📄';

export async function POST(request: NextRequest) {
  if (!(await isAdminRequest(request))) {
    return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  }
  if (!process.env.GEMINI_API_KEY) {
    return NextResponse.json({ error: 'AI suggestions are not configured yet.' }, { status: 503 });
  }

  try {
    const { name } = await request.json();
    if (!name || !name.trim()) {
      return NextResponse.json({ error: 'Category name is required.' }, { status: 400 });
    }

    const prompt = `Suggest ONE single emoji that best visually represents a document-storage category named "${name.trim()}" in a family document dashboard app (things like passports, insurance, medical records, school certificates, etc.).

Respond with ONLY that one emoji character and absolutely nothing else — no words, no explanation, no quotes.`;

    const geminiRes = await fetch(`${GEMINI_URL}?key=${process.env.GEMINI_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          maxOutputTokens: 40,
          temperature: 0.3,
          // gemini-2.5-flash has "thinking" enabled by default, and those
          // internal reasoning tokens count against maxOutputTokens — for
          // a task this simple they were silently consuming the entire
          // budget, leaving nothing left for the actual visible emoji.
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
    });

    if (!geminiRes.ok) {
      console.error('[suggest-icon] Gemini error', geminiRes.status, await geminiRes.text());
      return NextResponse.json({ icon: FALLBACK_ICON, fallback: true });
    }

    const data = await geminiRes.json();
    let raw = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';

    // Extract just the emoji — strip any stray whitespace/punctuation
    // Gemini might add despite the instruction, and guard against getting
    // back plain text instead of an emoji.
    const emojiMatch = raw.match(/\p{Extended_Pictographic}(\u200d\p{Extended_Pictographic})*/u);
    const icon = emojiMatch ? emojiMatch[0] : FALLBACK_ICON;

    if (!emojiMatch) {
      console.warn('[suggest-icon] No emoji found in Gemini response — falling back.', {
        finishReason: data?.candidates?.[0]?.finishReason,
        rawText: raw,
      });
    }

    return NextResponse.json({ icon, fallback: !emojiMatch });
  } catch (err: any) {
    console.error('[suggest-icon Error]', err);
    return NextResponse.json({ icon: FALLBACK_ICON, fallback: true });
  }
}
