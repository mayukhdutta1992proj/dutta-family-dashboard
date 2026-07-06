// src/app/api/drive/video-upload-chunk/route.ts
// ─────────────────────────────────────────────────────────────────────────────
// Relays ONE chunk of a video upload to Google's resumable session URL.
//
// Why this exists: uploading directly from the browser to Google's
// resumable upload endpoint hits a real wall — Google's upload API doesn't
// send CORS headers for arbitrary browser origins, so the browser blocks
// the response even though Google actually received the data successfully.
//
// This route works around that by having the browser send each small
// chunk to OUR OWN server instead (same-origin, no CORS involved at all),
// and our server does a plain server-to-server fetch to Google — CORS is
// a browser-only concept, so it never applies here.
//
// Each chunk must stay comfortably under Vercel's hard 4.5MB request body
// limit — see the client-side CHUNK_SIZE in src/lib/videoUpload.ts.
// ─────────────────────────────────────────────────────────────────────────────

import { NextRequest, NextResponse } from 'next/server';
import { isAuthenticatedRequest } from '@/lib/authGuard';

export const maxDuration = 30; // generous, though relaying ~4MB is normally a couple of seconds at most

export async function PUT(request: NextRequest) {
  if (!(await isAuthenticatedRequest(request))) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }
  try {
    const driveUploadUrl = request.headers.get('X-Drive-Upload-Url');
    const contentRange = request.headers.get('Content-Range');

    if (!driveUploadUrl) {
      return NextResponse.json({ error: 'Missing X-Drive-Upload-Url header.' }, { status: 400 });
    }
    // Defence in depth: only ever relay to Google's own upload domain,
    // never to an arbitrary URL a client might supply.
    if (!driveUploadUrl.startsWith('https://www.googleapis.com/upload/drive/')) {
      return NextResponse.json({ error: 'Invalid upload URL.' }, { status: 400 });
    }

    const chunkBytes = await request.arrayBuffer();

    const driveHeaders: Record<string, string> = {};
    if (contentRange) driveHeaders['Content-Range'] = contentRange;

    const driveRes = await fetch(driveUploadUrl, {
      method: 'PUT',
      headers: driveHeaders,
      body: chunkBytes,
    });

    // IMPORTANT: never pass through Google's raw 308 status code as our
    // OWN response status — fetch() can try to interpret any 3xx response
    // as a real HTTP redirect to follow, which is ambiguous here (there's
    // no Location header, just a resumable-upload-specific meaning for
    // 308). Instead, always respond 200 from OUR route, with a JSON body
    // telling the client whether more chunks are needed.
    if (driveRes.status === 308) {
      const range = driveRes.headers.get('Range'); // e.g. "bytes=0-4194303"
      return NextResponse.json({ done: false, range });
    }

    const text = await driveRes.text();
    let body: any = {};
    try { body = JSON.parse(text); } catch { /* non-JSON error body, ignore */ }

    if (!driveRes.ok) {
      return NextResponse.json({ error: body.error?.message || text || 'Upload chunk failed.' }, { status: driveRes.status });
    }

    return NextResponse.json({ done: true, fileId: body.id });
  } catch (err: any) {
    console.error('[video-upload-chunk Error]', err);
    return NextResponse.json({ error: err.message || 'Failed to relay upload chunk.' }, { status: 500 });
  }
}
