/**
 * Client-safe pieces of ITF cover images: the exact text a manager's wallet signs to set a cover (the server rebuilds
 * it and checks the signature), and the size/type limits both sides enforce.
 */
export const COVER_MAX_BYTES = 400 * 1024;
export const COVER_SIZE_PX = 800;
export const COVER_TYPES = ['image/webp', 'image/jpeg', 'image/png'] as const;
export type CoverType = (typeof COVER_TYPES)[number];

export function coverMessage(p: { vault: string; manager: string; imageSha256: string; issuedAt: string }) {
  return [
    'BEAVII: set the cover image of my ITF',
    `ITF: ${p.vault.toLowerCase()}`,
    `Manager: ${p.manager.toLowerCase()}`,
    `Image sha256: ${p.imageSha256.toLowerCase()}`,
    'Chain: 84532',
    `Issued: ${p.issuedAt}`,
  ].join('\n');
}

/** Served URL for a stored cover; `v` (its update time) busts caches when the manager replaces it. */
export const coverUrl = (vault: string, version: number) => `/api/etfs/${vault.toLowerCase()}/cover?v=${version}`;
