/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,

  // Security headers (audit F-08). The dApp asks users to sign transactions, so it must never be framed.
  // script-src: scripts only from this origin. Reown/WalletConnect are bundled, not loaded from a CDN, so no third-party
  // script host is needed; an injected <script src="https://evil..."> or eval() is refused. 'unsafe-inline' stays
  // because the App Router streams its payload in inline scripts (and the theme script in layout.tsx); dropping it
  // needs per-request nonces, which would make every page dynamic. 'unsafe-eval' only in dev (React refresh uses it).
  async headers() {
    const scriptSrc = ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'", ...(process.env.NODE_ENV === 'development' ? ["'unsafe-eval'"] : [])];
    const csp = [`script-src ${scriptSrc.join(' ')}`, "frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'", "form-action 'self'"];
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: csp.join('; ') },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
        ],
      },
    ];
  },

  // Base-only app: cross-chain and Flow pages were removed
  async redirects() {
    const legacy = ['/dashboard/flow-etf', '/dashboard/flow', '/dashboard/bridge', '/dashboard/swap', '/dashboard/auto-agent', '/dashboard/abi-test']
      .map((source) => ({ source, destination: '/dashboard/stocks', permanent: false }));
    // Mock pages removed in the journey cleanup: Portfolio replaces analytics and transactions
    const removed = [
      { source: '/dashboard/analytics', destination: '/dashboard' },
      { source: '/dashboard/transactions', destination: '/dashboard' },
      { source: '/dashboard/agent-report', destination: '/dashboard/agent' },
    ].map((r) => ({ ...r, permanent: false }));
    return [...legacy, ...removed];
  },
  
  // Image optimization configuration
  images: {
    formats: ['image/avif', 'image/webp'],
    minimumCacheTTL: 60 * 60 * 24 * 30,
  },
  
  // This repo is the workspace root. Without these, Next infers it from the nearest lockfile, which can be a stray
  // one in a parent directory (it picked ~/pnpm-lock.yaml), and traces files from the wrong place.
  outputFileTracingRoot: __dirname,
  turbopack: { root: __dirname },

  // Server-only SDKs loaded from node_modules at runtime instead of bundled by webpack (src/lib/cdp.ts).
  serverExternalPackages: ['@coinbase/cdp-sdk'],

  // Lint runs separately (`bun run lint`; the build script passes --no-lint). Type errors fail the build: the app
  // type-checks clean, so a new error is a real bug, not noise. tests/ is excluded in tsconfig (Bun types).
  eslint: {
    ignoreDuringBuilds: true,
    dirs: [],
  },

  // Handle ES modules and resolve import issues
  webpack: (config, { isServer }) => {
    // Handle ES modules
    config.resolve.fallback = {
      ...config.resolve.fallback,
      fs: false,
      net: false,
      tls: false,
    };

    // Handle bs58 and other problematic modules
    config.module.rules.push({
      test: /\.m?js$/,
      resolve: {
        fullySpecified: false,
      },
    });

    return config;
  },
};

module.exports = nextConfig; 