#!/usr/bin/env node
// scripts/get-drive-token.js
// ─────────────────────────────────────────────────────────────────────────────
// One-time script to get your Google Drive OAuth refresh token.
// Run once, copy the token to .env.local, never run again.
//
// Usage:
//   node scripts/get-drive-token.js YOUR_CLIENT_ID YOUR_CLIENT_SECRET
// ─────────────────────────────────────────────────────────────────────────────

const http  = require('http');
const https = require('https');
const url   = require('url');
const { exec } = require('child_process');

const CLIENT_ID     = process.argv[2];
const CLIENT_SECRET = process.argv[3];

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.log('\n❌  Usage: node scripts/get-drive-token.js YOUR_CLIENT_ID YOUR_CLIENT_SECRET\n');
  console.log('   Find these in Google Cloud Console → APIs & Services → Credentials → OAuth 2.0 Client IDs\n');
  process.exit(1);
}

const REDIRECT_URI = 'http://localhost:8080/callback';
// drive.file = only access files THIS APP creates. Cannot touch existing Drive files.
const SCOPE = 'https://www.googleapis.com/auth/drive.file';

const authUrl =
  `https://accounts.google.com/o/oauth2/v2/auth` +
  `?client_id=${encodeURIComponent(CLIENT_ID)}` +
  `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
  `&response_type=code` +
  `&scope=${encodeURIComponent(SCOPE)}` +
  `&access_type=offline` +
  `&prompt=consent`;  // forces refresh_token to be returned

console.log('\n🚀  Starting one-time Google Drive authorisation...\n');
console.log('📌  IMPORTANT: Sign in with mayukhdutta1992@gmail.com\n');
console.log('🔗  If browser does not open automatically, visit:\n');
console.log('    ' + authUrl + '\n');

// Open browser (Windows)
exec(`start "" "${authUrl}"`, (err) => {
  if (err) console.log('   (Could not auto-open browser — please open the URL above manually)\n');
});

// Local server to catch the OAuth callback
const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  if (parsed.pathname !== '/callback') { res.end(); return; }

  const code  = parsed.query.code;
  const error = parsed.query.error;

  if (error) {
    res.end('<h2>❌ Authorisation cancelled. Close this tab and try again.</h2>');
    server.close();
    console.log('\n❌  Authorisation was cancelled or denied.\n');
    process.exit(1);
  }

  if (!code) { res.end('No code received.'); return; }

  res.end(`
    <html><body style="font-family:sans-serif;padding:2rem;">
      <h2>✅ Authorised! Check your terminal for the refresh token.</h2>
      <p>You can close this tab.</p>
    </body></html>
  `);
  server.close();

  // Exchange code for tokens
  const postData = new URLSearchParams({
    code,
    client_id:     CLIENT_ID,
    client_secret: CLIENT_SECRET,
    redirect_uri:  REDIRECT_URI,
    grant_type:    'authorization_code',
  }).toString();

  const options = {
    hostname: 'oauth2.googleapis.com',
    path:     '/token',
    method:   'POST',
    headers:  {
      'Content-Type':   'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(postData),
    },
  };

  const tokenReq = https.request(options, (tokenRes) => {
    let data = '';
    tokenRes.on('data', (chunk) => data += chunk);
    tokenRes.on('end', () => {
      try {
        const result = JSON.parse(data);
        if (result.refresh_token) {
          console.log('\n✅  Success! Copy these 3 lines into your .env.local:\n');
          console.log(`GOOGLE_CLIENT_ID=${CLIENT_ID}`);
          console.log(`GOOGLE_CLIENT_SECRET=${CLIENT_SECRET}`);
          console.log(`GOOGLE_REFRESH_TOKEN=${result.refresh_token}`);
          console.log('\n🎉  Done! Now run: npm run dev\n');
        } else {
          console.log('\n❌  No refresh_token in response:', JSON.stringify(result, null, 2));
          console.log('\n   Tip: Make sure you added http://localhost:8080/callback as an');
          console.log('   Authorised redirect URI in your OAuth 2.0 Client ID settings.\n');
        }
      } catch (e) {
        console.log('\n❌  Failed to parse token response:', data);
      }
    });
  });

  tokenReq.on('error', (e) => console.error('\n❌  Token request error:', e));
  tokenReq.write(postData);
  tokenReq.end();
});

server.listen(8080, () => {
  console.log('⏳  Waiting for Google authorisation on http://localhost:8080 ...\n');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log('\n❌  Port 8080 is already in use. Close whatever is using it and try again.\n');
  } else {
    console.log('\n❌  Server error:', e);
  }
  process.exit(1);
});
