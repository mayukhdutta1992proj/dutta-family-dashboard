#!/usr/bin/env node
// scripts/copy-pdf-worker.js
// ─────────────────────────────────────────────────────────────────────────────
// Copies pdfjs-dist's worker script into public/, so the app serves it from
// its OWN origin instead of fetching it from an external CDN at runtime.
//
// This matters specifically for offline document viewing: the cached PDF
// bytes are available offline via the Cache API, but pdf.js still needs to
// load its worker script to actually render pages — if that worker is
// fetched from an external CDN, rendering silently fails with no
// connection, even though the document itself is fully cached.
//
// Runs automatically via the "postinstall" script in package.json, so the
// worker version always matches whatever pdfjs-dist version is actually
// installed (a mismatched worker/library version causes its own errors).
// ─────────────────────────────────────────────────────────────────────────────

const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', 'node_modules', 'pdfjs-dist', 'build', 'pdf.worker.min.mjs');
const dest = path.join(__dirname, '..', 'public', 'pdf.worker.min.mjs');

if (!fs.existsSync(src)) {
  console.warn('[copy-pdf-worker] pdfjs-dist worker not found — skipping (this is fine if pdfjs-dist isn\'t installed yet).');
  process.exit(0);
}

fs.copyFileSync(src, dest);
console.log('[copy-pdf-worker] Copied pdf.worker.min.mjs to public/ — served from our own origin, works offline.');
