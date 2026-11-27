'use client';

import Link from 'next/link';
import { Button } from '@/components/ui/button';
import ClientLayout from '@/components/ClientLayout';
import { ToastProvider } from '@/components/ui/use-toast';
import { WalletConnectButton } from '@/components/WalletConnectButton';
import { BrandMark, Wordmark } from '@/components/BrandMark';
import { Eye, Menu, Moon, Plus, Sun } from 'lucide-react';
import { BASE_SEPOLIA } from '@/config/base-sepolia';
import { SidebarProvider, useSidebar } from './SidebarProvider';
import { TestnetNotice } from './TestnetNotice';

interface RootLayoutContentProps {
  children: React.ReactNode;
}

function RootLayoutInner({ children }: RootLayoutContentProps) {
  const { theme, setTheme, toggleSidebar } = useSidebar();
  const nextTheme = theme === 'light' ? 'dark' : theme === 'dark' ? 'color-blind' : 'light';
  const ThemeIcon = theme === 'light' ? Sun : theme === 'dark' ? Moon : Eye;

  return (
    <ClientLayout>
      <ToastProvider>
        <header className="fixed z-50 w-full border-b bg-background/75 text-foreground backdrop-blur-xl supports-[backdrop-filter]:bg-background/60">
          <div className="container mx-auto flex h-16 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Button variant="ghost" size="icon" aria-label="Open sidebar" className="md:hidden" onClick={toggleSidebar}>
                <Menu className="h-5 w-5" />
              </Button>
              <Link href="/" className="flex shrink-0 items-center gap-2.5" aria-label="BAEVII home">
                <BrandMark size={30} />
                <Wordmark className="hidden min-[380px]:inline" />
              </Link>
              <nav className="ml-6 hidden items-center gap-1 lg:flex" aria-label="Primary">
                {[
                  ['Explore ITFs', '/dashboard/etfs'],
                  ['Portfolio', '/dashboard'],
                  ['Stocks', '/dashboard/stocks'],
                  ['Agents', '/dashboard/agents'],
                ].map(([label, href]) => (
                  <Link
                    key={href}
                    href={href}
                    className="rounded-md px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                  >
                    {label}
                  </Link>
                ))}
              </nav>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2.5">
              <div
                className="hidden items-center gap-2 rounded-full border bg-card px-3 py-1 font-mono text-[11px] uppercase tracking-[0.08em] text-muted-foreground xl:flex"
                title={`${BASE_SEPOLIA.name} (chain ${BASE_SEPOLIA.chainId})`}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-primary shadow-[0_0_6px_var(--primary)]" aria-hidden="true" />
                {BASE_SEPOLIA.name}
              </div>
              <Button size="sm" asChild className="hidden sm:inline-flex">
                <Link href="/dashboard/create">
                  <Plus /> Launch ITF
                </Link>
              </Button>
              <WalletConnectButton />
              {theme !== null && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Switch to ${nextTheme} mode`}
                  title={`Switch to ${nextTheme} mode`}
                  onClick={() => setTheme(nextTheme)}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <ThemeIcon className="h-[18px] w-[18px]" />
                </Button>
              )}
            </div>
          </div>
        </header>

        <div className="pt-16">
          <TestnetNotice />
          {children}
        </div>

        <footer className="mt-auto border-t bg-card/30">
          <div className="container mx-auto py-10">
            <div className="flex flex-col items-start justify-between gap-6 md:flex-row md:items-center">
              <Link href="/" className="flex items-center gap-2.5" aria-label="BAEVII home">
                <BrandMark size={28} />
                <Wordmark />
              </Link>
              <nav className="flex flex-wrap gap-x-6 gap-y-2 text-sm text-muted-foreground" aria-label="Footer">
                <Link href="/dashboard/etfs" className="hover:text-foreground">Explore ITFs</Link>
                <Link href="/dashboard/settings" className="hover:text-foreground">Contracts</Link>
                <Link href="/terms" className="hover:text-foreground">Terms</Link>
                <Link href="/privacy" className="hover:text-foreground">Privacy</Link>
              </nav>
            </div>
            <div className="mt-8 flex flex-col justify-between gap-2 border-t pt-6 font-mono text-[11px] leading-relaxed text-muted-foreground md:flex-row">
              <p>
                Testnet demo. Tokens have no value. Not investment advice. Not affiliated with Coinbase, Base or any listed
                company.
              </p>
              <p className="shrink-0">© {new Date().getFullYear()} BAEVII Labs</p>
            </div>
          </div>
        </footer>
      </ToastProvider>
    </ClientLayout>
  );
}

export function RootLayoutContent({ children }: RootLayoutContentProps) {
  return (
    <SidebarProvider>
      <RootLayoutInner>{children}</RootLayoutInner>
    </SidebarProvider>
  );
} 