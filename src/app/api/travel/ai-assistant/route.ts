// src/app/api/travel/ai-assistant/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// A basic AI trip-planning assistant using Google Gemini's free API tier
// (no credit card, no expiration — see aistudio.google.com). Any
// authenticated family member can ask a trip-planning question; the
// destination, mode, and budget already on the Travel page are passed
// along as context so answers stay relevant without the person having
// to repeat themselves.
//
// This gives text-based suggestions (itineraries, best time to visit,
// packing tips, etc.) — it does NOT pull live prices from booking sites,
// which would require a paid third-party travel API.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { isAuthenticatedRequest, getRequestPermissions, isPersonalAccessRequest } from '@/lib/authGuard';

const GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

export async function POST(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  if (!(await isPersonalAccessRequest(request))) {
    return NextResponse.json({ error: 'This page is restricted to Personal-access members.' }, { status: 403 });
  }
  const perms = await getRequestPermissions(request);
  if (!perms || !perms.travelAiChat) {
    return NextResponse.json({ error: 'You do not have access to the AI travel assistant.' }, { status: 403 });
  }
  if (!process.env.GEMINI_API_KEY) {
    return NextResponse.json(
      { error: 'AI assistant is not configured yet. Add GEMINI_API_KEY to .env.local.' },
      { status: 503 }
    );
  }

  try {
    const { question, from, destination, mode, budget } = await request.json();

    if (!question || !question.trim()) {
      return NextResponse.json({ error: 'Please enter a question.' }, { status: 400 });
    }

    const contextLines = [
      from ? `Starting from: ${from}` : null,
      destination ? `Destination they're considering: ${destination}` : null,
      mode ? `Recommended travel mode based on their budget: ${mode}` : null,
      typeof budget === 'number' ? `Available travel budget: ₹${budget.toLocaleString('en-IN')}` : null,
    ].filter(Boolean).join('\n');

    const prompt = `You are a helpful, concise trip-planning assistant for an Indian family dashboard app.
${contextLines ? `Context:\n${contextLines}\n` : ''}
The family member asks: "${question.trim()}"

Give a helpful, practical answer in 3-6 short sentences or a short bullet list. Keep it friendly and specific to their context if given. Do not invent real-time prices — you don't have access to live booking data.`;

    const geminiRes = await fetch(`${GEMINI_URL}?key=${process.env.GEMINI_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
      }),
    });

    if (!geminiRes.ok) {
      const errBody = await geminiRes.text();
      console.error('[Gemini Error]', geminiRes.status, errBody);
      return NextResponse.json({ error: 'The AI assistant is temporarily unavailable. Please try again.' }, { status: 502 });
    }

    const data = await geminiRes.json();
    const answer = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();

    if (!answer) {
      return NextResponse.json({ error: 'Could not get a response. Please try rephrasing your question.' }, { status: 502 });
    }

    return NextResponse.json({ answer });
  } catch (err: any) {
    console.error('[ai-assistant Error]', err);
    return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}
