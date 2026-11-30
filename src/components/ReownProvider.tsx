'use client';

import { ReactNode, useState } from 'react';
import { createAppKit } from '@reown/appkit/react';
import { WagmiProvider } from 'wagmi';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { baseSepolia } from '@reown/appkit/networks';
import { REOWN_NETWORKS, REOWN_PROJECT_ID, wagmiAdapter, wagmiConfig } from '@/config/reown';

// Server render only (the browser uses its own origin). Vercel exposes the project's production host to Next.js
// builds; the literal is the current production URL. (baevii.vercel.app is an unrelated old site.)
const PRODUCTION_ORIGIN = process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL
  ? `https://${process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL}`
  : 'https://beavii-lyart.vercel.app';

const metadata = {
  name: 'BEAVII',
  description: 'Create and manage tokenized-stock ITFs on Base',
  url: typeof window !== 'undefined' ? window.location.origin : PRODUCTION_ORIGIN,
  icons: [typeof window !== 'undefined' ? `${window.location.origin}/baevii-logo.png` : '/baevii-logo.png'],
};

// Created once at module load (client only), as Reown recommends
createAppKit({
  adapters: [wagmiAdapter],
  projectId: REOWN_PROJECT_ID,
  networks: REOWN_NETWORKS,
  defaultNetwork: baseSepolia,
  metadata,
  features: {
    analytics: false,
    email: true,
    socials: ['google', 'x', 'discord', 'github', 'apple'],
  },
  themeVariables: {
    '--w3m-accent': '#2563eb',
  },
});

export function ReownProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());

  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </WagmiProvider>
  );
}
