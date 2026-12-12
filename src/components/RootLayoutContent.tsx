'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Button } from '@/components/ui/button';
import ClientLayout from '@/components/ClientLayout';
import { ToastProvider } from '@/components/ui/use-toast';
import { WalletConnectButton } from '@/components/WalletConnectButton';
import { BrandMark, Wordmark } from '@/components/BrandMark';
import { Eye, Menu, Moon, Sun } from 'lucide-react';
import { cn } from '@/lib/utils';
import { BASE_SEPOLIA } from '@/config/base-sepolia';
import { SidebarProvider, useSidebar } from './SidebarProvider';
import { TestnetNotice } from './TestnetNotice';
import { LanguageProvider } from './i18n/LanguageProvider';
import { LanguagePicker } from './i18n/LanguagePicker';

interface RootLayoutContentProps {
  children: React.ReactNode;
}

function RootLayoutInner({ children }: RootLayoutContentProps) {
  const { theme, setTheme, toggleSidebar } = useSidebar();
  const nextTheme = theme === 'light' ? 'dark' : theme === 'dark' ? 'color-blind' : 'light';
  const ThemeIcon = theme === 'light' ? Sun : theme === 'dark' ? Moon : Eye;

  const pathname = usePathname();
  const nav = [
    ['Explore ITFs', '/dashboard/etfs'],
    ['Portfolio', '/dashboard'],
    ['Stocks', '/dashboard/stocks'],
    // ['Agents', '/dashboard/agents'], // hidden for now
  ] as const;

  return (
    <ClientLayout>
      <ToastProvider>
        <header className="fixed z-50 w-full border-b border-foreground/15 bg-background/85 text-foreground backdrop-blur-md">
          <div className="container mx-auto flex h-16 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Button variant="ghost" size="icon" aria-label="Open sidebar" className="md:hidden" onClick={toggleSidebar}>
                <Menu className="h-5 w-5" />
              </Button>
              <Link href="/" className="flex shrink-0 items-center gap-2" aria-label="BEAVII home">
                <BrandMark size={34} />
                <Wordmark className="hidden min-[380px]:inline" />
              </Link>
              <nav className="ml-8 hidden items-center gap-6 lg:flex" aria-label="Primary">
                {nav.map(([label, href]) => {
                  const active = href === '/dashboard' ? pathname === href : pathname.startsWith(href);
                  return (
                    <Link
                      key={href}
                      href={href}
                      aria-current={active ? 'page' : undefined}
                      className={cn(
                        'relative py-1 text-sm transition-colors after:absolute after:inset-x-0 after:-bottom-px after:h-px after:origin-left after:bg-brand after:transition-transform after:duration-200',
                        active ? 'text-foreground after:scale-x-100' : 'text-muted-foreground after:scale-x-0 hover:text-foreground hover:after:scale-x-100'
                      )}
                    >
                      {label}
                    </Link>
                  );
                })}
              </nav>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 sm:gap-3">
              <span
                className="hidden items-center gap-2 font-mono text-[11px] uppercase tracking-[0.08em] text-muted-foreground xl:flex"
                title={`${BASE_SEPOLIA.name} (chain ${BASE_SEPOLIA.chainId})`}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-success" aria-hidden="true" />
                {BASE_SEPOLIA.name}
              </span>
              <WalletConnectButton />
              <Button size="sm" asChild className="hidden sm:inline-flex">
                <Link href="/dashboard/create">Launch ITF</Link>
              </Button>
              <LanguagePicker />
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

        <footer className="mt-auto border-t border-foreground/15">
          <div className="container mx-auto py-12">
            <div className="grid gap-10 md:grid-cols-[1fr_auto] md:items-end">
              <div>
                <Link href="/" className="flex items-center gap-3" aria-label="BEAVII home">
                  <BrandMark size={56} />
                  <span className="font-display text-6xl leading-none tracking-tight sm:text-7xl">BEAVII</span>
                </Link>
                <p className="mt-4 max-w-md text-sm text-muted-foreground">
                  Investor Traded Funds of tokenized stocks on Base, published by a beaver who reads the prospectus.
                </p>
              </div>
              <nav className="flex flex-wrap gap-x-6 gap-y-2 text-sm" aria-label="Footer">
                <Link href="/dashboard/etfs" className="hover:text-brand">Explore ITFs</Link>
                <Link href="/dashboard/create" className="hover:text-brand">Launch an ITF</Link>
                <Link href="/dashboard/settings" className="hover:text-brand">Contracts</Link>
                <Link href="/terms" className="hover:text-brand">Terms</Link>
                <Link href="/privacy" className="hover:text-brand">Privacy</Link>
              </nav>
            </div>
            <div className="mt-10 flex flex-col justify-between gap-2 border-t border-foreground/15 pt-5 font-mono text-[11px] leading-relaxed text-muted-foreground md:flex-row">
              <p>
                Testnet demo. Tokens have no value. Not investment advice. Not affiliated with Coinbase, Base or any listed
                company.
              </p>
              <p className="shrink-0">© {new Date().getFullYear()} BEAVII Labs</p>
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
      <LanguageProvider>
        <RootLayoutInner>{children}</RootLayoutInner>
      </LanguageProvider>
    </SidebarProvider>
  );
} 