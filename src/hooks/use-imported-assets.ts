'use client';

import { useCallback, useEffect, useState } from 'react';
import type { TestStock } from '@/config/base-sepolia';

/**
 * User-imported Base tokens (launchpad tokens with a listed test copy), plus `importToken(address)` to add one.
 * importToken resolves to the asset (new or already imported) or throws an Error whose message says why it was refused.
 */
export function useImportedAssets() {
  const [assets, setAssets] = useState<TestStock[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    let live = true;
    fetch('/api/assets/imported', { cache: 'no-store' })
      .then((r) => r.json())
      .then((b: { enabled?: boolean; assets?: TestStock[] }) => {
        if (!live) return;
        setAssets(b.assets ?? []);
        setEnabled(b.enabled !== false);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  const importToken = useCallback(async (address: string, importedBy?: string | null): Promise<TestStock> => {
    setImporting(true);
    try {
      const res = await fetch('/api/assets/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address, importedBy }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; asset?: TestStock & { mainnetAddress?: string } };
      if (!res.ok || !body.asset) throw new Error(body.error ?? 'Import failed, try again.');
      const asset: TestStock = { kind: 'crypto', imported: true, ...body.asset };
      setAssets((prev) => (prev.some((a) => a.address.toLowerCase() === asset.address.toLowerCase()) ? prev : [...prev, asset]));
      return asset;
    } finally {
      setImporting(false);
    }
  }, []);

  return { assets, enabled, importing, importToken };
}

export const looksLikeAddress = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s.trim());
