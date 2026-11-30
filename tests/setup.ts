/**
 * Preloaded by bunfig.toml for every test file.
 * Loads .env.local (Bun skips it when NODE_ENV=test) only when TEST_ENV=1 (`bun run test:integration`). By default
 * nothing is loaded, so a plain `bun test` runs against the local file stores and can never write to the real
 * Supabase project with the service-role key.
 */
import fs from 'node:fs';
import path from 'node:path';
import { setDefaultTimeout } from 'bun:test';

const root = path.resolve(import.meta.dir, '..');

if (process.env.TEST_ENV === '1' && process.env.TEST_NO_ENV !== '1') {
  const file = path.join(root, '.env.local');
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

// Real network and real transactions: give every test room by default; slow ones set their own timeout.
setDefaultTimeout(60_000);
