import path from 'node:path';
import type { NextConfig } from 'next';

/**
 * The browser only ever talks to this Next.js origin. `/api/*` is forwarded to the API
 * service on the server side, so the httpOnly session cookie stays same-origin and no API
 * address, key or secret is ever shipped to the client bundle.
 * (The SSE stream `/api/v1/events` has its own streaming route handler — see
 * src/app/api/v1/events/route.ts — because a rewrite may buffer the response.)
 */
const apiTarget = (process.env.API_INTERNAL_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const repoRoot = path.resolve(process.cwd(), '../..');

/** Friendly aliases for the pages named in the product brief; each is the generic department page. */
const departmentAliases: Record<string, string> = {
  hr: 'hr',
  finance: 'finance',
  sales: 'sales',
  crm: 'crm',
  leads: 'crm',
  marketing: 'marketing',
  research: 'research',
  ecommerce: 'ecommerce',
};

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Separate build output for the e2e suite so it never collides with a running dev server.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  transpilePackages: ['@transfinity/shared'],
  turbopack: { root: repoRoot },
  outputFileTracingRoot: repoRoot,
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${apiTarget}/api/:path*` }];
  },
  async redirects() {
    return Object.entries(departmentAliases).map(([alias, id]) => ({
      source: `/app/${alias}`,
      destination: `/app/departments/${id}`,
      permanent: false,
    }));
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          // The microphone is used by the voice assistant on this origin only.
          { key: 'Permissions-Policy', value: 'microphone=(self), camera=(), geolocation=()' },
        ],
      },
    ];
  },
};

export default config;
