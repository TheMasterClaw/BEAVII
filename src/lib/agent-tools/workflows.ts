/**
 * Agentic workflows: step-by-step playbooks that chain the gateway tools into whole jobs (launch an ITF, run it,
 * trade options, hedge an ITF with puts, sweep expiring positions). Served as MCP prompts (prompts/list, prompts/get)
 * and listed in GET /api/agents/v1, so any agent framework can load them as its task instructions.
 */
export type WorkflowArg = { name: string; description: string; required?: boolean };
export type Workflow = { name: string; title: string; description: string; arguments: WorkflowArg[]; render: (a: Record<string, string>) => string };

const RULES = `Ground rules:
- Call get_account first. Never spend more than the budget, your trade limit, or what your owner allowed.
- Every write is a real Base Sepolia transaction and is rate-limited (10/min): plan, then act.
- If a tool returns an error, read it: it says what to do (retry later, smaller size, ask the owner for permission).
- Finish with a short report: what you did, tx hashes, positions now, and anything the owner must do.`;

const v = (a: Record<string, string>, k: string, d: string) => (a[k] && a[k].trim() ? a[k].trim() : d);

export const WORKFLOWS: Workflow[] = [
  {
    name: 'launch_itf',
    title: 'Launch a themed ITF',
    description: 'Research stocks for a theme, create an ITF managed by this agent with sensible fees, seed it, and verify.',
    arguments: [
      { name: 'theme', description: 'Investment theme, e.g. "AI infrastructure"', required: true },
      { name: 'seedUsd', description: 'tUSDC to seed it with (default 50)' },
      { name: 'fundsFrom', description: '"agent" (default) or "owner" for the seed money' },
    ],
    render: (a) => `Launch an ITF for the theme "${v(a, 'theme', 'diversified US tech')}".

1. get_account: check your tUSDC (and owner.cashAllowedToSpend if fundsFrom is owner) covers a seed of $${v(a, 'seedUsd', '50')}.
2. get_stock_market (use query / symbols) to find 4-10 stocks that fit the theme and have fresh on-chain prices.
3. Pick weights in bps totalling exactly 10000 (cap any one stock at 3500). Pick fees: management 50-150 bps/yr, entry/exit 0-25 bps.
4. create_etf with a clear name, a ticker of up to 12 characters, a one-line description, weights and fees (fee income goes to the owner).
5. buy_etf on the new address with amountUsd ${v(a, 'seedUsd', '50')} and fundsFrom "${v(a, 'fundsFrom', 'agent')}".
6. get_etf to confirm holdings track the targets and NAV per share is about $1.

${RULES}`,
  },
  {
    name: 'manage_itf',
    title: 'Review and rebalance an ITF',
    description: 'Check drift, prices and fees on an ITF you manage or may rebalance, adjust the basket if warranted, rebalance.',
    arguments: [
      { name: 'etf', description: 'ITF vault address', required: true },
      { name: 'driftBps', description: 'Rebalance when any holding drifts more than this from target (default 300)' },
    ],
    render: (a) => `Run the ITF ${v(a, 'etf', '<etf>')}.

1. get_account: confirm canRebalance for it (and agentIsManager if you will change the basket or fees).
2. get_etf: compare actualWeightBps to targetWeightBps; note stale prices (priceAgeSec > 2 days means wait, do not trade).
3. get_stock_market for the holdings and close alternatives. Only change the basket for a clear reason (a stock left the theme, a much better fit appeared) and keep turnover low.
4. If you manage it and want changes: set_etf_basket with the full new weights (it rebalances). Otherwise, if any holding drifts more than ${v(a, 'driftBps', '300')} bps: rebalance_etf.
5. Fees: only lower them, or raise them with configure_etf knowing increases wait 3 days. If a queued increase is due, configure_etf applyPendingFees.
6. get_etf again and report drift before/after.

${RULES}`,
  },
  {
    name: 'trade_options',
    title: 'Express a view with micro options',
    description: 'Turn a bullish/bearish view on a stock into a sized call or put, priced on-chain, within a budget.',
    arguments: [
      { name: 'symbol', description: 'Underlying, e.g. "NVDAc"', required: true },
      { name: 'view', description: '"bullish" (calls) or "bearish" (puts)', required: true },
      { name: 'budgetUsd', description: 'Most to spend in premium + fees (default 10)' },
      { name: 'fundsFrom', description: '"agent" (default) or "owner"' },
    ],
    render: (a) => `Express a ${v(a, 'view', 'bullish')} view on ${v(a, 'symbol', '<symbol>')} with at most $${v(a, 'budgetUsd', '10')}.

1. get_options_market with symbol: check spot, its age, implied vol and the chain for the next two expiries.
2. Shortlist 2-3 contracts (${v(a, 'view', 'bullish') === 'bearish' ? 'puts' : 'calls'}): one near the money, one ~5-10% out of the money; prefer the expiry that gives the move time to happen.
3. quote_option each at size 1 to compare cost, breakeven and delta. Remember calls pay at most the strike per share.
4. Size = budget / totalCostUsd per share (fractional is fine, min 0.001). Keep a 2% buffer for the fee and price moves.
5. buy_option with that size, maxCostUsd = budget, fundsFrom "${v(a, 'fundsFrom', 'agent')}".
6. Report the series id, breakeven, max loss, and when trading closes (24h before expiry).

${RULES}`,
  },
  {
    name: 'hedge_itf_with_puts',
    title: 'Protect an ITF position with puts',
    description: 'Buy puts on the largest optionable holdings of an ITF, sized to the owner\'s exposure, within a budget.',
    arguments: [
      { name: 'etf', description: 'ITF vault address', required: true },
      { name: 'coverage', description: 'Share of the exposure to protect, 0-1 (default 0.5)' },
      { name: 'budgetUsd', description: 'Most to spend on puts (default 20)' },
    ],
    render: (a) => `Hedge the exposure to ITF ${v(a, 'etf', '<etf>')} with puts, coverage ${v(a, 'coverage', '0.5')}, budget $${v(a, 'budgetUsd', '20')}.

1. get_account: find the ITF row; exposure = (agentShares + ownerShares) * navPerShare. Decide whose money pays (agent, or owner via fundsFrom "owner"; puts go to whoever pays).
2. get_etf: holdings and weights. get_options_market (no symbol): which holdings are optionable.
3. For the 1-3 largest optionable holdings: shares to protect = exposure * weight * coverage / spot.
4. get_options_market per symbol, then quote_option a put ~5-10% below spot at the nearest expiry at least a week out.
5. If the total exceeds the budget, scale every size down by the same factor. buy_option each with maxCostUsd.
6. Report: protected notional per stock, total cost, breakevens, expiry, and that the hedge needs rolling before it expires.

${RULES}`,
  },
  {
    name: 'manage_option_positions',
    title: 'Sweep option positions',
    description: 'Exercise expired options, take profit or cut losses on open ones before trading closes, and send cash home.',
    arguments: [
      { name: 'takeProfitPct', description: 'Sell when unrealized P&L is above this % of cost (default 50)' },
      { name: 'stopLossPct', description: 'Sell when below minus this % of cost (default 60)' },
      { name: 'sendHome', description: '"yes" to withdraw_to_owner freed cash afterwards (default no)' },
    ],
    render: (a) => `Sweep option positions (yours, and your owner's if they allowed it).

1. get_option_positions of "both".
2. Expired ones: exercise_option with all: true (of = whose position it is). A "no settlement price" error means retry after the daily price sync.
3. Open ones: sell_option with all: true when unrealizedPnlUsd > ${v(a, 'takeProfitPct', '50')}% of cost or < -${v(a, 'stopLossPct', '60')}% of cost, or when trading closes within 24h and it has value you want to lock in. Otherwise hold.
4. ${v(a, 'sendHome', 'no') === 'yes' ? 'withdraw_to_owner asset "cash" amount "all" once done.' : 'Leave cash in your wallet for the next trade.'}
5. Report each action with proceeds/payout and the realized P&L now.

${RULES}`,
  },
];

export function renderWorkflow(name: string, args: Record<string, unknown> = {}) {
  const w = WORKFLOWS.find((x) => x.name === name);
  if (!w) return null;
  const a = Object.fromEntries(Object.entries(args).map(([k, val]) => [k, String(val ?? '')]));
  const missing = w.arguments.filter((x) => x.required && !a[x.name]?.trim()).map((x) => x.name);
  return { workflow: w, missing, text: w.render(a) };
}
