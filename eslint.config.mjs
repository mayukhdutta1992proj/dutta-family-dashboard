import nextConfig from 'eslint-config-next';

const config = [
  {
    // Generated output, not source. Playwright's HTML reporter ships minified
    // copies of its own trace-viewer bundles under playwright-report/, and
    // linting those produced 186 rules-of-hooks errors against React code
    // nobody here wrote — drowning out real findings in this project's source.
    ignores: [
      '.next/**',
      'out/**',
      'coverage/**',
      'backups/**',
      'playwright-report/**',
      'test-results/**',
      'public/pdf.worker.min.mjs',
    ],
  },
  ...(Array.isArray(nextConfig) ? nextConfig : [nextConfig]),
];

export default config;
