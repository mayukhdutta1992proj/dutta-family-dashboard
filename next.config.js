/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    serverActions: { allowedOrigins: ['localhost:3000'] }
  },
  images: {
    domains: [
      'drive.google.com',
      'lh3.googleusercontent.com',
    ]
  },
  webpack: (config) => {
    // pdfjs-dist (used client-side for PDF expiry-date scanning) optionally
    // references the 'canvas' package for Node-side rendering, which we
    // never use — we only extract text in the browser. Without this,
    // webpack tries to bundle 'canvas' (a native addon) and fails.
    config.resolve.alias.canvas = false;
    return config;
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options',           value: 'DENY' },
          { key: 'X-Content-Type-Options',     value: 'nosniff' },
          { key: 'Strict-Transport-Security',  value: 'max-age=63072000; includeSubDomains; preload' },
          { key: 'Referrer-Policy',            value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy',         value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
      {
        source: '/icons/(.*)',
        headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
      },
      {
        // The pdf.js worker script — needed to render PDFs entirely
        // client-side. Cached aggressively so the browser reliably keeps
        // a copy after the first load, which is what lets offline PDF
        // viewing actually work: without a strong Cache-Control here, the
        // browser has no guarantee it kept a usable copy once the network
        // is unavailable (whether genuinely offline, or DevTools'
        // Offline throttling, which blocks even same-origin requests
        // that aren't already satisfied from cache).
        source: '/pdf.worker.min.mjs',
        headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
      },
      {
        source: '/manifest.json',
        headers: [{ key: 'Cache-Control', value: 'public, max-age=0, must-revalidate' }],
      },
    ];
  },
};

module.exports = nextConfig;
