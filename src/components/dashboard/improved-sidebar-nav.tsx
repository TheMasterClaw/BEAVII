'use client';

import { cn } from '@/lib/utils';
import { Briefcase, CandlestickChart, Cpu, LayoutDashboard, PlusCircle, Settings2, type LucideIcon } from 'lucide-react';
import { TransitionWrapper } from '@/components/ui/transition-wrapper';
import { BASE_SEPOLIA } from '@/config/base-sepolia';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

export interface ImprovedSidebarNavProps {
  items?: {
    title: string;
    href: string;
    icon: LucideIcon;
    description?: string;
    /** Items with a section are grouped under that heading after the main items. */
    section?: string;
  }[];
  className?: string;
  isCollapsed?: boolean;
}

// Main journey first (see, buy, launch), then the tools around it.
const defaultItems = [
  { title: 'Portfolio', href: '/dashboard', icon: LayoutDashboard, description: 'Your holdings and the ITFs you manage' },
  { title: 'Explore ITFs', href: '/dashboard/etfs', icon: Briefcase, description: 'Browse community stock baskets' },
  { title: 'Launch ITF', href: '/dashboard/create', icon: PlusCircle, description: 'Build a stock basket and earn its fees' },
  { title: 'Tokenized Stocks', href: '/dashboard/stocks', icon: CandlestickChart, description: 'Catalog, live prices and test funds' },
  // Hidden for now (pages still exist). To restore, uncomment and re-import Layers, Bot from lucide-react.
  // { title: 'Options', href: '/dashboard/options', icon: Layers, description: 'Fractional calls and puts on tokenized stocks' },
  // { title: 'Your Agents', href: '/dashboard/agents', icon: Bot, description: 'Give AI agents scoped accounts and permissions' },
  { title: 'Protocol Agent', href: '/dashboard/agent', icon: Cpu, description: 'Price-sync agent status', section: 'Developer' },
  { title: 'Network & Contracts', href: '/dashboard/settings', icon: Settings2, description: 'Addresses and network details', section: 'Developer' },
];


export function ImprovedSidebarNav({ items = defaultItems, className, isCollapsed = false }: ImprovedSidebarNavProps) {
  const pathname = usePathname();

  return (
    <div className={cn('flex h-full w-full flex-col px-3 py-2', className)}>
      {!isCollapsed && <p className="eyebrow mb-3 px-3">ITF Manager</p>}

      <nav className="flex flex-col gap-0.5" aria-label="Dashboard">
        {items.map((item, i) => {
          const heading = item.section && item.section !== items[i - 1]?.section ? item.section : null;
          // Match whole path segments, so /dashboard/agents doesn't light up /dashboard/agent
          const isActive = pathname === item.href || (item.href !== '/dashboard' && pathname.startsWith(`${item.href}/`));
          const Icon = item.icon;

          return (
            <div key={item.href}>
              {heading && !isCollapsed && <p className="eyebrow mb-2 mt-6 px-3">{heading}</p>}
              <TransitionWrapper className="w-full" transitionType={isActive ? 'slide-up' : undefined}>
                <Link
                  href={item.href}
                  className={cn(
                    'relative flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors md:py-2',
                    isActive
                      ? 'bg-secondary text-foreground before:absolute before:inset-y-2 before:left-0 before:w-0.5 before:rounded-full before:bg-brand'
                      : 'text-muted-foreground hover:bg-secondary hover:text-foreground',
                    isCollapsed && 'justify-center'
                  )}
                  aria-current={isActive ? 'page' : undefined}
                  title={isCollapsed ? item.title : item.description}
                >
                  <Icon className={cn('h-[18px] w-[18px] shrink-0', isActive ? 'text-brand' : '')} aria-hidden="true" />
                  {!isCollapsed && <span>{item.title}</span>}
                </Link>
              </TransitionWrapper>
            </div>
          );
        })}
      </nav>

      {!isCollapsed && (
        <div className="mt-auto pt-6">
          <div className="border-t border-foreground/15 px-3 pt-4">
            <p className="eyebrow">Network</p>
            <div className="mt-2 flex items-center gap-2 text-sm">
              <span className="h-2 w-2 rounded-full bg-success" aria-hidden="true" />
              <span className="font-medium">{BASE_SEPOLIA.name}</span>
            </div>
            <p className="mt-1 font-mono text-[11px] text-muted-foreground">chain {BASE_SEPOLIA.chainId}</p>
          </div>
        </div>
      )}
    </div>
  );
}
