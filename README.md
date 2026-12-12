# BEAVII: Investor Traded Funds on Base

**Using the app?** Read the [User Guide](docs/user-guide.md).

## Tokenized stocks on Base Sepolia

The app now runs on **Base Sepolia (chain 84532)** with tokenized-stock ITFs (Investor Traded Funds), built for Base's
[Stocks Maxxing Season](https://www.base.org/stocksmaxxing) (Programmable Stock Markets track).

- **Test stocks:** Base B-20 Asset tokens created through the B-20 factory precompile
  (`0xB20f000000000000000000000000000000000000`). Each one mirrors a Coinbase tokenized stock on Base mainnet
  (same name, decimals and ISIN). **All 415** Coinbase tokenized stocks are included, shown as `tAAPLc`, `tBRK.Bc`
  and so on. `scripts/create-stock-tokens.mjs` creates them with deterministic salts and grants the StockExchange
  MINT/BURN in the creation call. It's re-runnable and picks up new listings.
- **Prices** ([`src/lib/stock-prices-core.mjs`](src/lib/stock-prices-core.mjs)): the issuer's NAV from the
  [Coinbase Tokenized Stocks API](https://docs.base.org/sdks/tokenized-stocks/overview) where published (13 stocks).
  The other 402 use the underlying's market price (Yahoo Finance, keyless, batched) × the token multiplier.
  Company names were cross-checked for all 415. The agent pushes prices onto the StockExchange in batches of 100
  (`GET /api/stocks/agent`, every minute from Supabase pg_cron:
  [`supabase/migrations/20261212000000_price_sync_cron.sql`](supabase/migrations/20261212000000_price_sync_cron.sql),
  which needs the `price_sync_url` and `price_sync_secret` Vault secrets set before it does anything). Each run pushes
  only prices that moved at least 0.1% or are over an hour old. [`.github/workflows/price-sync.yml`](.github/workflows/price-sync.yml)
  (hourly) and the daily Vercel cron are backstops. Syncing needs the agent secret, and `GET /api/health` returns 503
  when the sync stops or skips a token for over 6 hours, so put it on an uptime monitor. Trading only uses recent prices: the
  StockDesk refuses prices older than 2h, and `scripts/tighten-price-age.mjs` sets the same window on StockOptions
  (and, with `--exchange`, ITF cash deposits/redemptions) once `/api/health` shows the sync running reliably. A days-old price that
  anyone can compare with the live market is a free option for traders.
- **ITFs anyone can launch:** [`contracts/ETFFactory.sol`](contracts/ETFFactory.sol) clones
  [`contracts/StockBasketVault.sol`](contracts/StockBasketVault.sol) (EIP-1167, ~0.8M gas). The creator becomes the
  **manager**: they pick up to 20 stocks, set weights, rebalance, and earn the ITF's fees. Each ITF is an ERC-20 share
  token. Deposit tUSDC and the basket is bought at NAV. Redeem for tUSDC at NAV, or in kind.
- **Shared exchange:** [`contracts/StockExchange.sol`](contracts/StockExchange.sol) is the one NAV price feed and the only
  holder of MINT/BURN on the test tokens, so a new ITF needs no role grants. Issuance-style minting stands in for buying
  through a venue on testnet.
- **UI:** `/dashboard` (portfolio: holdings, ITFs you manage, first-run steps), `/dashboard/etfs` (explore ITFs),
  `/dashboard/etfs/<address>` (buy, redeem, and the manager console), `/dashboard/create` (launch an ITF),
  `/dashboard/stocks` (catalog, live prices, test funds), `/dashboard/agents` (your AI agents),
  `/dashboard/agent` (protocol agent status) and `/dashboard/settings` (network and contracts).

### Manager fees

| Fee | Limit | How it is paid |
| --- | --- | --- |
| Management | 5% / year | Streamed: new shares are minted continuously, so the manager owns `rate × time` of AUM |
| Entry | 1% | Taken from the shares minted on each deposit |
| Exit | 1% | Taken from the shares redeemed |

Fees are paid in the ITF's own shares to the manager's `feeRecipient`, so earnings rise and fall with the fund. The
protocol keeps `protocolFeeBps` of every fee (factory setting, max 30%, default 20%) for its `treasury`. Holder
protections: fee **increases** wait 3 days (`setFees` queues them, `applyPendingFees` activates them), while decreases
apply at once. Pausing an ITF stops deposits and cash redemptions, but **in-kind redemption always works**. Rebalancing
trades at the exchange NAV, so it never changes the fund's value.

### Dividends

Each ITF has a dividend **policy** set by its manager (`setDividendPolicy`):

| Policy | Income goes to | Holders |
| --- | --- | --- |
| Accumulate (default) | `reserveCash`: counted in NAV, invested at the next rebalance | Nothing to do: NAV per share rises |
| Distribute | Split pro-rata over shares (dividend-per-share accumulator, so transfers carry no past dividends) | `claimDividends` (tUSDC), `reinvestDividends` (new shares at NAV, no entry fee), or `setAutoReinvest(true)`: anyone (the agent, daily) can then call `reinvestFor` |

Income has three sources:

- **Underlying dividends.** Real Coinbase stock tokens pay no cash. The issuer reinvests each dividend by raising the
  token's multiplier, and the price feed (underlying × live multiplier) already includes it. So
  [`contracts/DividendOracle.sol`](contracts/DividendOracle.sol) records each dividend (per-token amount and ex-date,
  from Yahoo, pushed daily by `/api/stocks/agent?task=dividends`). An Accumulate ITF only notes it; a Distribute ITF
  sells that dividend's worth of the holding at NAV and pays it out. Posts can force a value-neutral sale but never
  mint, and the oracle skips anything off: a future or >30-day-old ex-date, <20 days since the last one, or >5% of
  the price.
- **Payout from fund** (`payDividendFromFund(bps)`, manager, Distribute only): up to 10% of the fund, once a day.
  Holdings and the reserve are cut pro-rata, so NAV per share drops by exactly what each share receives.
- **Top-up** (`fundDividends(amount)`, anyone): tUSDC split across holders, or added to NAV under Accumulate.

Vault changes reach new ITFs only (existing clones keep their code). Turn dividends on with
`node scripts/migrate-factory.mjs`, then `node scripts/deploy-dividends.mjs`. ITFs from older factories show no
dividend card.

### Deploy

```bash
bun install
npm run contracts:compile        # only after editing contracts/*.sol
npm run deploy:base-sepolia      # 1st run generates DEPLOYER_PRIVATE_KEY in .env.local and prints its address
# fund that address at https://portal.cdp.coinbase.com/onchain-tools/faucet (0.02 Base Sepolia ETH is plenty)
node scripts/deploy-base-sepolia.mjs --core   # tUSDC, StockExchange, vault implementation, ETFFactory
node scripts/create-stock-tokens.mjs          # B-20 stock tokens (grants the exchange MINT/BURN)
npm run deploy:base-sepolia      # lists stocks, seeds prices, creates the flagship bMAG7 via the factory
npm run setup:agent              # 1st run generates STOCK_AGENT_PRIVATE_KEY; fund it, run again to grant its roles
bun run dev                      # open http://localhost:3000/dashboard/stocks
```

**Onchain limits on the agent key** (run once, after `setup:agent`):

```bash
node scripts/deploy-guards.mjs --plan   # show the steps, send nothing
node scripts/deploy-guards.mjs          # PriceGuard + StockFaucet, then move the agent's roles onto them
node scripts/migrate-factory.mjs        # new vault implementation (queued fee increases lapse after 7 days)
```

After that the agent key can't set prices or mint directly. Prices go through
[`contracts/PriceGuard.sol`](contracts/PriceGuard.sol): each token can move at most ±25% from an anchor that resets
once a day, and out-of-band updates are skipped, not reverted. Faucet mints go through
[`contracts/StockFaucet.sol`](contracts/StockFaucet.sol), which has a per-address cooldown and a daily cap, and sizes
stock drips from the exchange price. A leaked agent key can then move a price at most 25% a day and mint at most
the faucet's daily cap. For a real large move (a split), push it as the exchange owner with `exchange.setPrices`,
then call `priceGuard.resetAnchors`. Until the guards are deployed, the app falls back to the old direct paths.

The deploy script can be re-run safely: tokens use deterministic salts (`getB20Address`), and finished steps are skipped.
See `.env.example` for `STOCK_AGENT_SECRET` / `CRON_SECRET`, which gate rebalancing and the cron.

**Keys:** the deployer owns the exchange and factory and admins every token, so it stays on your machine. The web
server signs with `STOCK_AGENT_PRIVATE_KEY` only (price sync, flagship rebalance, faucet mints). In production the
app refuses to start signing without it, or if it equals the deployer key. Do not set `DEPLOYER_PRIVATE_KEY` on Vercel.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/stocks?address=` | Catalog, live NAV, vault holdings, wallet balances |
| `POST /api/stocks/faucet` `{address, stock?}` | Mint 1,000 tUSDC (+ ~$250 of one stock); 6h cooldown per address and IP, hourly cap |
| `POST /api/stocks/agent` `{action}` | `sync-prices`, `rebalance`, `set-weights`, `settle-options`, `set-vols` (all need the Bearer secret) |
| `POST /api/flow/rebalance` | Legacy flagship rebalance (Bearer secret) |
| `GET /api/flow/portfolio` | Vault portfolio in the legacy ITF shape |
| `GET /api/etfs?manager=` | Every user-created ITF (or one manager's): AUM, NAV, fees, manager earnings |
| `GET /api/etfs/:address?account=` | One ITF: holdings, target vs actual weights, pending fee changes, account position |
| `GET /api/portfolio?account=` | An account's ITF positions, the ITFs it manages, and its tUSDC |
| `GET /api/flow/agent` | Protocol agent status: gas, authorizations, flagship price age (all onchain) |
| `GET /api/options/book?address=` | Order book: series, open orders, fee schedule, a wallet's longs/shorts and cash flow |
| `GET /api/options?address=` | Options pool state, optionable stocks (spot + implied vol), open series, a wallet's positions and LP share |

> Testnet only. Test tokens have no value. Mainnet Coinbase tokenized stocks are only available to eligible persons
> outside the US, and the program rules exclude products that enable trading for US users.

### Fractional options (calls and puts)

[`contracts/StockOptions.sol`](contracts/StockOptions.sol) sells European, cash-settled calls and puts on the tokenized
stocks in any size down to 0.001 of a share. UI: `/dashboard/options`.

- **Counterparty:** one tUSDC pool. LPs deposit and earn every premium. The pool sells at Black-Scholes value plus a 3%
  spread, and buys back at value minus 3% until 24h before expiry. Pricing is in
  [`contracts/OptionMath.sol`](contracts/OptionMath.sol) and mirrored in [`src/lib/options-math.ts`](src/lib/options-math.ts).
- **Fully backed:** every option locks its strike in cash. Puts pay `max(K-S, 0)`. Calls pay `min(max(S-K, 0), K)`, so a
  call's payout is capped at a 100% rally above the strike. Calls are priced as that K/2K spread. The pool locks at
  most 80% of its cash, and LPs can only withdraw cash that isn't backing open options. LP value counts open options at
  fair value.
- **Listing:** weekly expiries (Fridays 21:00 UTC, up to 5 weeks out) on an exchange-style strike grid within ±50% of
  spot. A series is created by its first trade. Positions are ERC-1155 tokens.
- **Settlement:** at the first exchange price pushed at or after expiry. The cron calls `settleExpired()` after each
  price sync, though anyone can call it. Holders then `exercise`.
- **Platform revenue:** every trade pays a fee to the treasury, on top of the LPs' spread. The fee is
  `max($0.02, min(0.03% of notional, 12.5% of premium))`. Exercise pays `min(0.02% of notional, 12.5% of payout)`, and
  nothing if the option expired worthless. The $0.02 floor means even a 0.001-share trade covers the gas the platform
  spends syncing prices and settling it. Use `setFees` / `setTreasury` to change this (bounded onchain). The treasury
  defaults to the ITF factory's.
- **Profit and loss:** the contract tracks each holder's all-in cost (premium + fee) per position. Cost moves with
  ERC-1155 transfers. Selling or exercising books realised P&L onchain (`realizedPnl`, `Realized` events). LP deposits
  are tracked the same way (`lpCostBasis`, `lpRealizedPnl`). The page shows paid / value now / P&L per position, open
  and realised totals, and the platform's fees earned.
- **Vols:** set per stock by the agent (`{"action":"set-vols","vols":{"TSLAc":0.6}}`). A vol of 0 stops new trades on
  that stock.

**Writing options and trading with other users** ([`contracts/OptionsBook.sol`](contracts/OptionsBook.sol)):
- **Covered calls:** lock one share per call. These calls are *not* capped; the holder is paid `(S-K)/S` shares per
  call at expiry (net-share settlement), and the writer gets the rest of the share back.
- **Cash-secured puts:** lock the strike in tUSDC, settled in cash.
- **Writing:** writing mints a long+short pair. The long is the same kind of ERC-1155 token, and you can sell it.
- **Order book:** limit bids (cash escrowed) and asks (options escrowed, or written on the spot), with partial fills.
  Buying options you're short closes the pair and frees the collateral, so "buy to close" is just a buy.
- **Fees (modelled on tastytrade):** only a taker *opening* a position pays: $0.01 per share ($1 per 100-share
  contract), $0.02 minimum, $10 cap per fill. Closing, posting orders and exercise are free. Use `setFees` to change it.
- **P&L:** `cashFlow[account][series]` is the net cash in or out (premiums, fees, put payouts, redemptions).
  Position P&L = cash flow + value of what you still hold.

**Multi-leg, spreads and rolls:**
- **Atomic multi-leg trades:** `fillMany` fills up to 8 orders in one transaction under a single net debit/credit limit.
  Every leg fills or none do. The strategy builder's "Trade all legs now" plans each leg against the best resting
  order (`src/lib/options-combo.ts`).
- **Spread margin:** a short can be written against longs you hold in another strike of the same stock, expiry and type
  (`writeSpread`, or `hedgeId` on a combo leg). It locks the hedge plus only the strike gap, so a bull put spread locks
  its $5 width, not the $95 strike. Settling the short series settles and exercises its hedges inside the book.
- **Rolls:**
  - Order-book positions roll to the same strike one week later in one transaction (close + reopen, written as a
    `fillMany`).
  - Pool positions roll in two transactions (sell back, then buy).
- **Order chains** (`GET /api/options/history`): every order (a combo counts as one) is linked by the series it
  touches, so a roll joins the old and new position into one chain from first open to final close, with net cash per
  order and per chain.

**Volatility and backtesting:**
- **IV rank / percentile** (`GET /api/options/vol`): the vol the pool prices at, compared with the stock's past year of
  rolling 30-day realised vol. Also shows 10/30/90-day realised vol.
- **Auto vols:** `POST /api/stocks/agent {"action":"auto-vols"}` sets every pool vol to 30-day realised × 1.1 (floor 15%).
- **Backtest** (`GET /api/options/backtest?symbol=&strategy=&weeks=`): opens the strategy every Friday over the past
  year of real closes. It prices the way the app does (realised vol × 1.1, spread, fees) and holds to expiry. Reports
  P&L, win rate, average win/loss, max drawdown, capital at risk and every trade.

**Analytics on the page:** Greeks, expected move (±1 SD), probability of profit, and a P&L-at-expiry curve for the
ticket. A strategy builder (long call/put, covered call, cash-secured put, bull/bear spreads, straddle, strangle, iron
condor) shows legs, net debit/credit, max profit/loss, breakevens, POP and net Greeks. Each leg links to where it
trades (pool or book). A strategy that sells a call uses only uncapped book calls, so its risk stays defined.

```bash
npm run contracts:compile
node scripts/deploy-options.mjs --plan   # then without --plan: pool (seeds 100k tUSDC, SEED_USDC=...) + order book
bun test ./tests/unit/options-math.test.ts
ANVIL_BIN=$(which anvil) bun test ./tests/contracts/   # full lifecycle on a local chain (needs foundry's anvil)
```

> The onchain price updates when it moves, at most once a minute (from the 24/7 Base market outside US trading hours), so anyone who knows the live price can trade against a stale quote.
> The 24h cutoff blocks trading with the settlement price already known. A mainnet version needs a low-latency oracle.

**Legal notes.** The app shows a site-wide testnet notice and links to [`/terms`](src/app/terms/page.tsx) and
[`/privacy`](src/app/privacy/page.tsx). The UI says "ITF" (Investor Traded Fund), not "ETF", because ETF is a regulated term. ISINs are
kept in the data but not shown or searchable in the UI. The non-Coinbase prices come from Yahoo Finance's unofficial
endpoint, whose terms forbid commercial use. That is fine for a demo, but switch to a licensed market-data provider
before running this as a product. A mainnet version (real assets, manager fees, a protocol treasury) would need
securities counsel, KYC/AML and geoblocking first.

### Verify with X

`/verify` links a wallet to an X account. The wallet signs a message (no gas), then the user signs in with X
(OAuth 2.0 + PKCE, read-only scopes). The server reads `GET /2/users/me` once, revokes the token, and stores only the
X id, handle and display name with the wallet. It uses the same database as agent accounts (Supabase:
`supabase/migrations/*_x_links.sql`). One X account maps to one wallet: a new link replaces the old one on both sides.

Setup: create an X developer app with OAuth 2.0 enabled, then set `X_CLIENT_ID`, `X_CLIENT_SECRET` and
`X_VERIFY_SECRET` (see `.env.example`). Register the callback URL `https://<your-domain>/api/verify-x/callback`.
Each verification makes one `users/me` call, so check your X API plan's limits.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/verify-x/start` `{address, issuedAt, signature}` | Checks the wallet signature and returns the X sign-in URL |
| `GET /api/verify-x/callback` | X redirects here; saves the link and returns to `/verify` |
| `GET /api/verify-x/status/:address` | Public: the X handle linked to a wallet |
| `POST /api/verify-x/unlink` `{address, issuedAt, signature}` | Deletes the wallet's link |

### Discovery: activity, leaderboard, manager profiles, stock pages

- **Activity feed** on every ITF page, on each manager's profile and as *Your activity* on the portfolio: buys,
  redemptions, rebalances, weight and fee changes, decoded from vault events. After any wallet transaction confirms,
  the browser posts its hash to `POST /api/activity`; the server reads the receipt from the chain and keeps only logs
  from verified vaults, so a client can't forge activity. Agent-gateway trades are recorded the same way, server-side.
- **Leaderboard** (`/dashboard/etfs?tab=leaderboard`): ITFs ranked by 7- or 30-day NAV return, AUM, or fees earned.
- **Manager profiles** (`/dashboard/managers/<address>`): the manager's verified X account, the ITFs they run,
  totals, and activity across their funds. Manager names across the app show `@handle` once a wallet is verified.
- **Stock pages** (`/dashboard/stocks/<symbol>`): onchain price, the underlying's price history (Yahoo, × the token
  multiplier), which ITFs hold the stock, and *Launch an ITF with …* (prefills the create form).
- **Manager console**: weight presets (equal, price-weighted, current mix), a rebalance preview showing the trades a
  rebalance would make (with unsaved edits), and cumulative fee earnings by type.

Storage uses the same backend as NAV history. With Supabase, apply
`supabase/migrations/20261130010000_etf_activity.sql` (and `20261130000000_rate_limits.sql` for shared rate limits).
Then backfill past activity once:

```bash
bun scripts/backfill-activity.ts               # resumable; --minutes 5 to stop early
```

The public RPC returns 200 blocks per `eth_getLogs` and Base Sepolia makes 5 blocks a second, so the backfill walks
~2,200 calls per day of history (about 4 minutes per day at the default 10–15 calls/s). With a private RPC set
`BASE_SEPOLIA_RPC_URL` and `ACTIVITY_LOG_RANGE=2000` (or more) to go much faster. Activity sent outside the app (direct
contract calls) appears after the next backfill run.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/activity?etf=&actor=&kind=&limit=` | Activity, newest first. `kind=fee` (with `etf`) returns fee records |
| `POST /api/activity` `{tx}` | Record what a confirmed transaction did to any ITF (public, rate-limited) |
| `GET /api/managers?address=…` | Verified X handles for up to 50 wallets |
| `GET /api/managers/:address` | A manager's profile: X account, ITFs, totals |
| `GET /api/stocks/:symbol?range=1mo\|3mo\|1y` | One stock: onchain price, underlying history, holders |

### Connect your own agent (Hermes, OpenClaw, Grok bots, ...)

Users connect their own AI agents at **`/dashboard/agents`**. Every agent gets **its own account**: a wallet owned by
the user who created it. An agent can only trade with:

1. **Funds in its own account.** The owner sends it tUSDC (and ETH for gas, or let the testnet sponsor cover it).
   What it buys stays in its account. The owner can withdraw everything back at any time.
2. **The owner's funds, up to what the owner allows on-chain:**

| Permission | Granted by the owner | What the agent can do |
| --- | --- | --- |
| Spend cash | `tUSDC.approve(agent, amount)` | Buy ITF shares with up to that much of the owner's tUSDC; the shares go to the owner |
| Sell shares | `etf.approve(agent, shares)` | Redeem up to that many of the owner's ITF shares; the tUSDC goes to the owner |
| Rebalance | `etf.setAgentAuthorization(agent, true)` (ITF managers) | Rebalance that ITF |

The dashboard has buttons for each of these and for revoking them. The only place an agent can send funds is its
owner's wallet. Owners can also set a maximum trade size, issue a new API key, or revoke the key; a revoked agent's
funds can still be withdrawn.

**Setup**

```bash
echo "AGENT_WALLET_SEED=$(openssl rand -hex 32)" >> .env.local   # derives every agent wallet; keep it secret and backed up
```

Agent wallets are derived from `AGENT_WALLET_SEED`, so no private key is stored. Losing the seed loses every
agent wallet, and leaking it exposes them all. The registry (owners, key hashes, limits) uses Supabase when `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` are set (run [`supabase/migrations/20261125000000_agent_accounts.sql`](supabase/migrations/20261125000000_agent_accounts.sql)
once in the SQL editor), or Upstash Redis via `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN`. One of the two is
required on Vercel; locally the registry falls back to `.data/agents.json`.
On testnet, `STOCK_AGENT_PRIVATE_KEY` tops up agent gas (0.001 ETH when below 0.0003); set `AGENT_GAS_SPONSOR=off`
to turn that off. Top-ups happen only once an action is known to be possible, stop at `AGENT_GAS_SPONSOR_FLOOR_ETH`
(default 0.01) and `AGENT_GAS_DAILY_BUDGET_ETH` (default 0.02/day), and sponsored gas can't be withdrawn: while
sponsorship is on, `withdraw_to_owner` for ETH leaves 0.0013 ETH in the wallet.

**Tools** (all act from the agent's own wallet)

| Tool | Does |
| --- | --- |
| `get_account` | The agent's balances, trade limit, and every permission the owner has granted. Agents should call it first |
| `list_etfs`, `get_etf`, `get_stock_market` | Market data |
| `buy_etf` `{etf, amountUsd, fundsFrom: agent\|owner}` | Buy shares at NAV |
| `sell_etf` `{etf, shares\|all, sharesOf: agent\|owner, minCashOut?}` | Redeem shares for tUSDC |
| `rebalance_etf` `{etf}` | Requires the ITF manager's authorization |
| `set_etf_weights` `{etf, weights}` | Only for ITFs whose ownership the agent's wallet holds |
| `withdraw_to_owner` `{asset: cash\|eth\|<etf>, amount\|"all"}` | Send funds back to the owner |

Reads are limited to 60/min per agent and writes to 10/min. Agents can't trigger price syncs: letting a caller choose
when the oracle moves enables a buy -> sync -> sell arbitrage, so prices only move on the protocol agent's schedule.

**Connecting.** The dashboard shows the API key once. Agents send it as `Authorization: Bearer <key>`.

| Endpoint | Use |
| --- | --- |
| `POST /api/agents/v1/mcp` | MCP server (Streamable HTTP, JSON responses) for Hermes, OpenClaw, Claude, Cursor |
| `GET /api/agents/v1` | Tools as OpenAI-style `functions` for Grok/xAI and other function-calling bots |
| `GET /api/agents/v1/openapi.json` | OpenAPI 3.1 for GPT Actions, LangChain and other OpenAPI clients |
| `POST /api/agents/v1/tools/{name}` | Call one tool; the JSON body is its arguments |
| `GET`/`POST /api/agents/v1/accounts[/:id]` | Owner management (create, rotate, revoke, limits, withdraw), authorized by a wallet signature |

```yaml
# MCP client config (the exact keys vary by client)
mcp_servers:
  beavii:
    url: https://<your-domain>/api/agents/v1/mcp
    headers: { Authorization: "Bearer bva_..." }
```

```bash
curl -X POST https://<your-domain>/api/agents/v1/tools/buy_etf -H "Authorization: Bearer bva_..." \
  -d '{"etf":"0x1f5D...","amountUsd":25,"fundsFrom":"owner"}'
```

Notes: Agent wallets are custodied by the server, so whoever runs it can move agent funds (but not owners' funds
beyond what they allowed). Rate limits and per-wallet transaction ordering live in memory per server instance, so
on Vercel they are approximate. Each tool call is logged as `[agent-gateway] <agent id> (<name>, owner …)`. The code is in
[`src/lib/external-agents.ts`](src/lib/external-agents.ts) and [`src/lib/agent-accounts/`](src/lib/agent-accounts/).

## Network: Base only

BEAVII is a **Base-only** app. There is no chain switcher, bridge or cross-chain swap.

- **Network:** Base Sepolia (chain ID `84532`, `0x14a34`)
- **RPC:** `https://sepolia.base.org` (override with `NEXT_PUBLIC_BASE_SEPOLIA_RPC_URL` / `BASE_SEPOLIA_RPC_URL`)
- **Explorer:** https://sepolia.basescan.org
- **Config:** [`src/config/base-sepolia.ts`](src/config/base-sepolia.ts), with addresses in
  [`src/config/deployments/base-sepolia.json`](src/config/deployments/base-sepolia.json)

When you connect, the wallet is asked to switch to Base Sepolia, and to add the network if it isn't there yet.

## Setup

```bash
bun install
cp .env.example .env.local   # fill in the values
bun run dev
```

## Testing

Run tests with:
```
bun test
```

## Building for Production

Build the application for production:
```
bun run build
```

Start the production server:
```
bun run start
```

This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
