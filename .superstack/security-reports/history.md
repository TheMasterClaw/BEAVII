## 2026-11-25 — BEAVII
- Mode: Comprehensive
- Findings: 16 (C: 0, H: 3, M: 6, L: 3, I: 4)
- New: 16 | Resolved: 0 | Persistent: 0 (first audit)
- Confidence gate: 2/10

### 2026-11-25 remediation (same day)
- F-01 fixed: /api/flow/rebalance requires the bearer secret and no longer proxies it; shared logic in src/lib/stock-agent.ts; constant-time secret compare.
- F-02 code side fixed: production refuses DEPLOYER_PRIVATE_KEY as signer; scripts/setup-agent-key.mjs grants a separate agent key narrow roles. Pending: run the script, rotate Vercel env.
- F-09 partly fixed: removed 9 unused deps + Moralis; ethers 6.17.0. npm audit 67 -> 25 (critical 3 -> 0). Remaining highs come from @reown/appkit (no upstream fix).
- Agent key live: 0x31776787A64b529E3A1764ffa4BdFffb6F63CD6d (exchange agent, flagship agent, factory defaultAgent, MINT_ROLE on 416 tokens). Verified via staticCall + a real 415-price sync in production mode.
- F-03 server side fixed: sync-prices requires the bearer secret; public Sync buttons removed. Contract-side fix (delayed pricing) still open.
- F-04 mitigated: per-IP + per-address cooldown, hourly cap, agent gas floor, signer lock (per instance; KV needed for global limits).
- F-07 fixed: normalized symbols (max 50), fixed listing limits. F-08 partly: anti-framing + HSTS/nosniff/referrer/permissions headers; full script CSP pending.
- F-10 fixed: etfId validated + encoded. F-11 fixed in agent, faucet, market routes.
- Open: F-05, F-06 (need contract redeploy), F-12 (mock verification), Vercel env rotation.
- F-05 fixed for new ETFs, downgraded to LOW: all 415 stocks use 8 decimals, so the inflation attack was mostly theoretical. New vault impl 0x5D04f93b1F2175ce6adba4aC6a93782b0E407D85 adds DEAD_SHARES + depositWithMin. New factory 0xF30480a76721a4972cead4cFa69e0ff083358ab8 (exchange.setFactory). Old flagship 0x1f5D…62aB kept (still listed, still works). On-chain test: 5/5 safety checks passed (victim lost $0.0000013 of $150 after a $100 donation).
- F-06 mitigated off-chain: the agent holds back moves >25% vs the onchain price (syncPrices({force:true}) overrides). On-chain bound needs an exchange redeploy (mainnet).
- F-12 fixed: mock verification routes return 404 in production unless ENABLE_MOCK_VERIFICATION=true; duplicate src/app/verify-twitter routes removed.
- Vercel (project `beavii`): prod env has STOCK_AGENT_PRIVATE_KEY, STOCK_AGENT_SECRET, CRON_SECRET, CMC_API_KEY; DEPLOYER_PRIVATE_KEY absent. Deployment dpl_BL8AiTZv5BHvZvRfN5z1C7531A6j (Ready) matches the local security fixes file-for-file. Deployment Protection (SSO) is on.
- Not yet verified: that prod STOCK_AGENT_PRIVATE_KEY is 0x3177…CD6d (sensitive vars can't be read back); confirm from the first cron sync tx sender.
- New surface to audit: AGENT_WALLET_SEED (src/lib/agent-accounts derives every agent wallet from it), the Supabase/Postgres secrets, and /api/agents/v1.
- Vercel prod env overwritten (user-approved) with the local STOCK_AGENT_PRIVATE_KEY (0x3177…CD6d), STOCK_AGENT_SECRET, CRON_SECRET; AGENT_WALLET_SEED and CMC_API_KEY untouched. Production redeployed (beavii-5v8cglmri). Prod signer = verified agent key by construction; first cron sync will confirm on-chain.

## 2026-11-29 — BEAVII
- Mode: Comprehensive
- Findings: 10 new (C: 0, H: 2, M: 1, L: 3, I: 4)
- New: 10 (N-01..N-10) | Resolved since last: 7 (F-01, F-05 new ETFs, F-07, F-10, F-11 original routes, F-12, F-16) | Persistent: F-02 partial, F-03 contract side, F-04, F-06, F-08, F-09, F-13
- Regressions: F-03 reopened via agent tool sync_prices (N-01); F-11 class back in the new agent routes (N-05)
- Confidence gate: 2/10

### 2026-11-29 remediation (same day, uncommitted)
- N-01 fixed (in working tree, by a parallel session): sync_prices removed from AGENT_TOOLS; StalePrice message no longer points agents at it.
- N-02 mostly fixed (parallel session): ensureGas after balance checks in sendToOwner; sponsor floor 0.01 ETH; daily budget 0.02 ETH (per instance); ETH withdraw reserve = MIN_GAS + TOP_UP so sponsored gas can't be cashed out. Still open: the top-up tx runs outside withAgentSigner (nonce race with price sync/faucet).
- N-03 fixed: replay id = sha256(signed message) in owner-auth.ts and x-verification/wallet-auth.ts. Verified: original signature accepted; EIP-2098 and v=0/1 re-encodings refused ("signature already used").
- N-02 closed: ensureGas top-up now runs inside withAgentSigner (no nonce race with price sync/faucet); floor checked inside the queue; cooldown + budget rolled back when nothing was broadcast.
- Regression tests: tests/unit/auth.test.ts (re-encoded signature replays refused, owner + X link), tests/unit/gas-sponsor.test.ts (queue, floor, rollback, cooldown, daily budget, withdraw reserve), tests/unit/logic.test.ts (sync_prices must not be an agent tool). `TEST_NO_ENV=1 bun test tests/unit`: 62 pass, 0 fail.

## 2026-12-10 — BEAVII
- Mode: Comprehensive
- Findings: 11 new (C: 0, H: 1, M: 4, L: 6, I: 6)
- New: A-01..A-11 | Resolved since last: N-01, N-02, N-03, N-05, F-08 (mostly) | Persistent: F-03 contract side (A-02), F-09 (A-11), F-02/F-06 onchain (A-01)
- Key: agent key still directly authorized on the exchange and holds MINT_ROLE (deploy-guards phase 2 never ran); price ages still 7d/4d; StockDesk (undeployed) mints cash at hourly prices behind a 0.10% fee
- Confidence gate: 2/10

### 2026-12-12 remediation
- A-01 fixed: deploy-guards.mjs phase 2 run. Agent key de-authorized on the exchange (tx 0x39abf051…621a) and MINT_ROLE revoked on 416 tokens (the other 306 never had it). Re-plan shows 0/722 left; onchain: exchange.authorizedAgents(agent)=false, PriceGuard=true, agent MINT on tUSDC/tAALc=false, faucet MINT=true. The first run stopped once on a public-RPC nonce lag; the re-run finished.
- A-09 fixed: .env.local chmod 600.
