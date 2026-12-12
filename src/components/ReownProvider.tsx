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

const SOCIALS: ('google' | 'x' | 'discord' | 'github' | 'apple')[] = ['google', 'x', 'discord', 'github', 'apple'];

// Created once at module load (client only), as Reown recommends
const appKit = createAppKit({
  adapters: [wagmiAdapter],
  projectId: REOWN_PROJECT_ID,
  networks: REOWN_NETWORKS,
  defaultNetwork: baseSepolia,
  metadata,
  features: {
    analytics: false,
    email: true,
    socials: SOCIALS,
  },
  themeVariables: {
    '--w3m-accent': '#2563eb',
  },
});

// Reown Cloud can switch on "Reown Authentication" (a sign-in message on every connect, where cancelling disconnects
// the wallet), and the cloud setting overrides local options. The app has no use for that session: every signed action
// asks for its own message. Turn the flag off the moment AppKit stores the cloud config (it reads the flag a network
// round trip later, so a reconnecting wallet never gets prompted), and clear any sign-in hook once startup is done.
// The cloud config also replaces the local email/socials options: when the dashboard has social login on but no
// providers ticked, it sends `config: null` and AppKit hides email and every social button. Put the local ones back.
if (typeof window !== 'undefined') {
  appKit.subscribeRemoteFeatures((features) => {
    if (!features) return;
    const patch: Partial<typeof features> = {};
    if (features.reownAuthentication) patch.reownAuthentication = false;
    if (features.email === false) patch.email = true;
    if (!Array.isArray(features.socials) || features.socials.length === 0) patch.socials = SOCIALS;
    // Only update when something changed: the update re-fires this listener
    if (Object.keys(patch).length) appKit.updateRemoteFeatures({ ...features, ...patch });
  });
  appKit
    .ready()
    .then(() => appKit.updateOptions({ siwx: undefined }))
    .catch(() => undefined);
}

export function ReownProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());

  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </WagmiProvider>
  );
}
