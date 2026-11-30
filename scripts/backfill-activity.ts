// Backfills the ITF activity feed from chain history (src/lib/activity/indexer.ts).
//
//   bun scripts/backfill-activity.ts            scan from the saved cursor (or the oldest ITF) to the chain head
//   bun scripts/backfill-activity.ts --minutes 5  stop after 5 minutes (re-run to continue; progress is saved)
//
// Writes to the same backend the app uses (.env.local: Supabase, else Upstash Redis, else .data/activity.json).
// Apply supabase/migrations/20261130010000_etf_activity.sql first when using Supabase.
//
// The public RPC returns 200 blocks per eth_getLogs and Base Sepolia makes 5 blocks a second, so a day of history
// is ~2,200 calls, about 2.5 minutes at the default 15 calls/s. After the backfill, the app records new activity
// from confirmed transactions, so this only needs to run once (and again to pick up anything sent outside the app).
// A private RPC (BASE_SEPOLIA_RPC_URL) with ACTIVITY_LOG_RANGE=2000 or more is much faster.
import { syncActivity } from '@/lib/activity/indexer';
import { activityStore } from '@/lib/activity/store';

const i = process.argv.indexOf('--minutes');
const minutes = i > 0 ? Number(process.argv[i + 1]) : Infinity;
const deadline = Date.now() + minutes * 60_000;

if (!activityStore.enabled()) {
  console.error('No activity backend: on Vercel set SUPABASE_* or UPSTASH_* (locally the .data/ file is used).');
  process.exit(1);
}

let total = 0;
for (;;) {
  const budgetMs = Math.max(5_000, Math.min(60_000, deadline - Date.now()));
  const r = await syncActivity({
    budgetMs,
    onProgress: (p) => process.stdout.write(`\rblock ${p.cursor}  ${p.behindBlocks.toLocaleString()} behind  ${total + p.indexed} events   `),
  });
  total += r.indexed;
  if (!r.enabled || r.cursor === null) {
    console.log('\nNothing to index (no ITFs yet).');
    break;
  }
  process.stdout.write(`\rblock ${r.cursor}  ${r.behindBlocks.toLocaleString()} behind  ${total} events   `);
  if (r.behindBlocks <= 1) {
    console.log('\nCaught up.');
    break;
  }
  if (Date.now() >= deadline) {
    console.log('\nTime is up; run again to continue from here.');
    break;
  }
}
