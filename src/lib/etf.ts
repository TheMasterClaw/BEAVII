/**
 * User-created ITFs: ETFFactory + cloned StockBasketVault + shared StockExchange on Base Sepolia.
 * Server-side (uses ethers). Client components import from @/lib/etf-shared and @/lib/abis/client instead.
 */
import { ethers } from 'ethers';
import FactoryJSON from '@/lib/abis/ETFFactory.json';
import ExchangeJSON from '@/lib/abis/StockExchange.json';
import { ASSETS, DEPLOYMENT, findStock, type TestStock } from '@/config/base-sepolia';
import { STOCK_VAULT_ABI, getBaseSepoliaProvider } from '@/lib/stock-vault';
import { importedAssets, importedToTestStock } from '@/lib/imported-assets/store';
import {
  ETF_FACTORY_ADDRESS,
  FACTORY_DEPLOYED,
  LEGACY_FACTORY_ADDRESSES,
  STOCK_EXCHANGE_ADDRESS,
  type EtfDetail,
  type EtfDividends,
  type EtfFees,
  type EtfHolding,
  type EtfSummary,
} from '@/lib/etf-shared';

export * from '@/lib/etf-shared';

export const ETF_FACTORY_ABI = FactoryJSON.abi as ethers.InterfaceAbi;
export const STOCK_EXCHANGE_ABI = ExchangeJSON.abi as ethers.InterfaceAbi;

export function getEtfFactory(runner: ethers.ContractRunner = getBaseSepoliaProvider()) {
  return new ethers.Contract(ETF_FACTORY_ADDRESS, ETF_FACTORY_ABI, runner);
}

export function getEtfVault(address: string, runner: ethers.ContractRunner = getBaseSepoliaProvider()) {
  return new ethers.Contract(address, STOCK_VAULT_ABI, runner);
}

export function getStockExchange(runner: ethers.ContractRunner = getBaseSepoliaProvider()) {
  return new ethers.Contract(STOCK_EXCHANGE_ADDRESS, STOCK_EXCHANGE_ABI, runner);
}

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL3_ABI = ['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])'];
const vaultIface = new ethers.Interface(STOCK_VAULT_ABI);

/** Batch view calls on one vault into a single Multicall3 eth_call (fails if any call reverts). */
async function vaultCalls(address: string, calls: [fn: string, args?: unknown[]][]): Promise<any[]> {
  const mc = new ethers.Contract(MULTICALL3, MULTICALL3_ABI, getBaseSepoliaProvider());
  const res: { success: boolean; returnData: string }[] = await mc.aggregate3(
    calls.map(([fn, args]) => ({ target: address, allowFailure: false, callData: vaultIface.encodeFunctionData(fn, args ?? []) })),
  );
  return res.map((r, i) => {
    const decoded = vaultIface.decodeFunctionResult(calls[i][0], r.returnData);
    return decoded.length === 1 ? decoded[0] : decoded;
  });
}

const n18 = (x: bigint) => Number(ethers.formatEther(x));
const toFees = (f: { managementFeeBps: bigint; entryFeeBps: bigint; exitFeeBps: bigint }): EtfFees => ({
  managementFeeBps: Number(f.managementFeeBps),
  entryFeeBps: Number(f.entryFeeBps),
  exitFeeBps: Number(f.exitFeeBps),
});

export async function readEtfSummary(address: string): Promise<EtfSummary> {
  const [name, symbol, description, manager, feeRecipient, fees, protocolFeeBps, tv, nav, supply, mUsd, pUsd, createdAt, assetCount] =
    await vaultCalls(address, [
      ['name'],
      ['symbol'],
      ['description'],
      ['owner'],
      ['feeRecipient'],
      ['fees'],
      ['protocolFeeBps'],
      ['getTotalValue'],
      ['getNetAssetValue'],
      ['totalSupply'],
      ['managerFeesUsd'],
      ['protocolFeesUsd'],
      ['createdAt'],
      ['assetCount'],
    ]);
  return {
    address,
    name,
    symbol,
    description,
    manager,
    feeRecipient,
    fees: toFees(fees),
    protocolFeeBps: Number(protocolFeeBps),
    totalValueUsd: n18(tv),
    navPerShare: n18(nav),
    totalShares: n18(supply),
    managerFeesUsd: n18(mUsd),
    protocolFeesUsd: n18(pUsd),
    createdAt: Number(createdAt),
    assetCount: Number(assetCount),
  };
}

/** Dividend state, or null when the vault predates dividends (its calls revert, so they're read failure-tolerant). */
export async function readEtfDividends(address: string, account?: string | null): Promise<EtfDividends | null> {
  const who = account ?? ethers.ZeroAddress;
  const fns: [string, unknown[]?][] = [
    ['dividendPolicy'],
    ['reserveCash'],
    ['dividendCash'],
    ['totalDividendsDistributed'],
    ['lastPayoutTime'],
    ['PAYOUT_COOLDOWN'],
    ['MAX_PAYOUT_BPS'],
    ['dividendOracle'],
    ['dividendOf', [who]],
    ['dividendsWithdrawn', [who]],
    ['autoReinvest', [who]],
  ];
  const mc = new ethers.Contract(MULTICALL3, MULTICALL3_ABI, getBaseSepoliaProvider());
  const res: { success: boolean; returnData: string }[] = await mc.aggregate3(
    fns.map(([fn, args]) => ({ target: address, allowFailure: true, callData: vaultIface.encodeFunctionData(fn, args ?? []) })),
  );
  if (!res[0]?.success || res[0].returnData === '0x') return null;
  const v = res.map((r, i) => vaultIface.decodeFunctionResult(fns[i][0], r.returnData)[0]);
  const dec = DEPLOYMENT.cashToken?.decimals ?? 6;
  const cashN = (x: bigint) => Number(ethers.formatUnits(x, dec));
  const [policy, reserve, unclaimed, total, lastPayout, cooldown, maxBps, oracle, owed, claimed, auto] = v as [
    bigint, bigint, bigint, bigint, bigint, bigint, bigint, string, bigint, bigint, boolean,
  ];
  return {
    policy: policy === BigInt(1) ? 'distribute' : 'accumulate',
    reserveUsd: cashN(reserve),
    unclaimedUsd: cashN(unclaimed),
    totalDistributedUsd: cashN(total),
    lastPayout: Number(lastPayout),
    nextPayoutAt: lastPayout > BigInt(0) ? Number(lastPayout + cooldown) : 0,
    maxPayoutBps: Number(maxBps),
    oracle: oracle === ethers.ZeroAddress ? '' : oracle,
    account: account ? { owedUsd: cashN(owed), owedWei: owed.toString(), claimedUsd: cashN(claimed), autoReinvest: auto } : null,
  };
}

export async function readEtfDetail(address: string, account?: string | null): Promise<EtfDetail> {
  const [summary, [paused, lastRebalance, pending, eta, accrued, holdings, shares], dividends] = await Promise.all([
    readEtfSummary(address),
    vaultCalls(address, [
      ['paused'],
      ['lastRebalanceTime'],
      ['pendingFees'],
      ['pendingFeesEta'],
      ['previewAccruedFeeShares'],
      ['getHoldings'],
      ['balanceOf', [account ?? ethers.ZeroAddress]],
    ]),
    readEtfDividends(address, account).catch((e) => {
      console.error(`readEtfDetail: dividend read failed for ${address}`, e);
      return null;
    }),
  ]);
  const now = Math.floor(Date.now() / 1000);
  const total = summary.totalValueUsd;
  // User-imported launchpad tokens aren't in the static catalog; look them up in the store.
  const imported = new Map((await importedAssets.all().catch(() => [])).map((x) => [x.address.toLowerCase(), importedToTestStock(x)]));
  const rows: EtfHolding[] = holdings
    .filter((h: { targetWeight: bigint; balance: bigint }) => h.targetWeight > BigInt(0) || h.balance > BigInt(0))
    .map((h: { token: string; targetWeight: bigint; balance: bigint; price: bigint; priceUpdatedAt: bigint; valueUsd: bigint; decimals: bigint }) => {
      const s = findStock(h.token) ?? imported.get(h.token.toLowerCase());
      const value = n18(h.valueUsd);
      return {
        token: h.token,
        symbol: s?.testSymbol ?? `${h.token.slice(0, 6)}…`,
        name: s?.name ?? 'Unknown asset',
        iconUrl: s?.iconUrl,
        targetWeightBps: Number(h.targetWeight),
        actualWeightBps: total > 0 ? Math.round((value / total) * 10_000) : 0,
        balance: ethers.formatUnits(h.balance, Number(h.decimals)),
        priceUsd: h.price > BigInt(0) ? Number(ethers.formatUnits(h.price, 8)) : null,
        priceAgeSec: h.priceUpdatedAt > BigInt(0) ? now - Number(h.priceUpdatedAt) : null,
        valueUsd: value,
      };
    });

  let acct: EtfDetail['account'] = null;
  if (account) {
    const cashAddr = DEPLOYMENT.cashToken?.address;
    const cash: bigint = cashAddr
      ? await new ethers.Contract(cashAddr, ['function balanceOf(address) view returns (uint256)'], getBaseSepoliaProvider()).balanceOf(account)
      : BigInt(0);
    const sharesN = n18(shares);
    const lower = account.toLowerCase();
    acct = {
      address: account,
      shares: sharesN,
      sharesWei: shares.toString(),
      valueUsd: sharesN * summary.navPerShare,
      cash: Number(ethers.formatUnits(cash, DEPLOYMENT.cashToken?.decimals ?? 6)),
      isManager: summary.manager.toLowerCase() === lower,
      feeRecipientValueUsd: summary.feeRecipient.toLowerCase() === lower ? sharesN * summary.navPerShare : 0,
    };
  }

  return {
    ...summary,
    paused,
    lastRebalance: Number(lastRebalance),
    pendingFees: eta > BigInt(0) ? toFees(pending) : null,
    pendingFeesEta: Number(eta),
    accruedFeeShares: n18(accrued),
    holdings: rows,
    dividends,
    account: acct,
  };
}

export async function listEtfs(manager?: string | null): Promise<EtfSummary[]> {
  if (!FACTORY_DEPLOYED) return [];
  // Current factory first, then retired ones; each newest first.
  const list: string[] = [];
  for (const addr of [ETF_FACTORY_ADDRESS, ...LEGACY_FACTORY_ADDRESSES]) {
    const f = new ethers.Contract(addr, ETF_FACTORY_ABI, getBaseSepoliaProvider());
    const addrs: string[] = manager ? await f.etfsOf(manager) : await f.allETFs();
    list.push(...[...addrs].reverse());
  }
  const out: EtfSummary[] = [];
  // Sequential chunks: each summary is one Multicall3 eth_call, and the public RPC allows ~25 req/s.
  for (let i = 0; i < list.length; i += 10) {
    const chunk = await Promise.allSettled(list.slice(i, i + 10).map((a) => readEtfSummary(a)));
    chunk.forEach((r, j) => {
      if (r.status === 'fulfilled') out.push(r.value);
      else console.error(`listEtfs: failed to read ${list[i + j]}`, r.reason);
    });
  }
  return out;
}

export interface PortfolioPosition {
  etf: EtfSummary;
  shares: number;
  sharesWei: string;
  valueUsd: number;
}

/** A tokenized stock or crypto test token held directly in the wallet (not through an ITF). */
export interface PortfolioToken {
  token: string;
  symbol: string;
  name: string;
  kind: 'stock' | 'crypto';
  iconUrl?: string;
  /** User-imported launchpad token (no /dashboard/stocks page). */
  imported: boolean;
  balance: number;
  /** Onchain StockExchange price; null if the token isn't priced there. */
  priceUsd: number | null;
  valueUsd: number;
}

export interface Portfolio {
  account: string;
  cash: number;
  positions: PortfolioPosition[];
  managed: EtfSummary[];
  /** Stocks and crypto in the wallet itself, largest value first. */
  tokens: PortfolioToken[];
}

const balanceIface = new ethers.Interface(['function balanceOf(address) view returns (uint256)']);
const priceIface = new ethers.Interface(['function price(address token) view returns (uint256)']);

/** The account's balance of every catalog and imported asset, priced by the shared StockExchange. */
async function readWalletTokens(account: string): Promise<PortfolioToken[]> {
  const imported = await importedAssets.all().catch(() => []);
  const seen = new Set<string>();
  const assets: TestStock[] = [...ASSETS, ...imported.map(importedToTestStock)].filter((s) => {
    const k = s.address?.toLowerCase();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (!assets.length) return [];

  const mc = new ethers.Contract(MULTICALL3, MULTICALL3_ABI, getBaseSepoliaProvider());
  const calls = assets.flatMap((s) => [
    { target: s.address, allowFailure: true, callData: balanceIface.encodeFunctionData('balanceOf', [account]) },
    ...(STOCK_EXCHANGE_ADDRESS ? [{ target: STOCK_EXCHANGE_ADDRESS, allowFailure: true, callData: priceIface.encodeFunctionData('price', [s.address]) }] : []),
  ]);
  const per = STOCK_EXCHANGE_ADDRESS ? 2 : 1;
  const res: { success: boolean; returnData: string }[] = [];
  for (let i = 0; i < calls.length; i += 400) res.push(...(await mc.aggregate3(calls.slice(i, i + 400))));
  const decode = (iface: ethers.Interface, fn: string, r?: { success: boolean; returnData: string }) =>
    r && r.success && r.returnData !== '0x' ? (iface.decodeFunctionResult(fn, r.returnData)[0] as bigint) : BigInt(0);

  const out: PortfolioToken[] = [];
  assets.forEach((s, i) => {
    const bal = decode(balanceIface, 'balanceOf', res[i * per]);
    if (bal === BigInt(0)) return;
    const p = per === 2 ? decode(priceIface, 'price', res[i * per + 1]) : BigInt(0);
    const balance = Number(ethers.formatUnits(bal, s.decimals));
    const priceUsd = p > BigInt(0) ? Number(ethers.formatUnits(p, 8)) : null;
    out.push({
      token: s.address,
      symbol: s.testSymbol,
      name: s.name,
      kind: s.kind === 'crypto' ? 'crypto' : 'stock',
      iconUrl: s.iconUrl,
      imported: Boolean(s.imported),
      balance,
      priceUsd,
      valueUsd: priceUsd ? balance * priceUsd : 0,
    });
  });
  return out.sort((x, y) => y.valueUsd - x.valueUsd || y.balance - x.balance);
}

/** Every ITF the account holds shares in or manages, its tUSDC, and the stocks/crypto it holds directly. */
export async function readPortfolio(account: string): Promise<Portfolio> {
  const provider = getBaseSepoliaProvider();
  const tokensP = readWalletTokens(account).catch((e) => {
    console.error('readPortfolio: wallet token read failed', e);
    return [] as PortfolioToken[];
  });
  const factories = FACTORY_DEPLOYED ? [ETF_FACTORY_ADDRESS, ...LEGACY_FACTORY_ADDRESSES] : [];
  const lists = await Promise.all(
    factories.map(async (addr) => {
      const f = new ethers.Contract(addr, ETF_FACTORY_ABI, provider);
      const [all, mine]: [string[], string[]] = await Promise.all([f.allETFs(), f.etfsOf(account)]);
      return { all: [...all].reverse(), mine: [...mine].reverse() };
    }),
  );
  const all = lists.flatMap((l) => l.all);
  const managedSet = new Set(lists.flatMap((l) => l.mine).map((a) => a.toLowerCase()));

  const cashAddr = DEPLOYMENT.cashToken?.address;
  const targets = [...all, ...(cashAddr ? [cashAddr] : [])];
  const mc = new ethers.Contract(MULTICALL3, MULTICALL3_ABI, provider);
  const res: { success: boolean; returnData: string }[] = targets.length
    ? await mc.aggregate3(targets.map((target) => ({ target, allowFailure: true, callData: balanceIface.encodeFunctionData('balanceOf', [account]) })))
    : [];
  const bal = res.map((r) => (r.success && r.returnData !== '0x' ? (balanceIface.decodeFunctionResult('balanceOf', r.returnData)[0] as bigint) : BigInt(0)));
  const cash = cashAddr ? Number(ethers.formatUnits(bal[bal.length - 1], DEPLOYMENT.cashToken?.decimals ?? 6)) : 0;

  const wanted = all.filter((a, i) => bal[i] > BigInt(0) || managedSet.has(a.toLowerCase()));
  const summaries = new Map<string, EtfSummary>();
  for (let i = 0; i < wanted.length; i += 10) {
    const chunk = await Promise.allSettled(wanted.slice(i, i + 10).map((a) => readEtfSummary(a)));
    chunk.forEach((r, j) => {
      if (r.status === 'fulfilled') summaries.set(wanted[i + j].toLowerCase(), r.value);
      else console.error(`readPortfolio: failed to read ${wanted[i + j]}`, r.reason);
    });
  }

  const positions: PortfolioPosition[] = [];
  all.forEach((a, i) => {
    const etf = summaries.get(a.toLowerCase());
    if (!etf || bal[i] === BigInt(0)) return;
    const shares = n18(bal[i]);
    positions.push({ etf, shares, sharesWei: bal[i].toString(), valueUsd: shares * etf.navPerShare });
  });
  positions.sort((x, y) => y.valueUsd - x.valueUsd);
  const managed = all.filter((a) => managedSet.has(a.toLowerCase())).map((a) => summaries.get(a.toLowerCase())).filter(Boolean) as EtfSummary[];

  return { account, cash, positions, managed, tokens: await tokensP };
}

export async function isFactoryEtf(address: string): Promise<boolean> {
  if (!FACTORY_DEPLOYED || !ethers.isAddress(address)) return false;
  for (const f of [ETF_FACTORY_ADDRESS, ...LEGACY_FACTORY_ADDRESSES]) {
    if (await new ethers.Contract(f, ETF_FACTORY_ABI, getBaseSepoliaProvider()).isVault(address)) return true;
  }
  return false;
}

export interface EtfHolder {
  etf: EtfSummary;
  targetWeightBps: number;
  /** Token units held (whole tokens). */
  balance: number;
  active: boolean;
}

/** Every ITF that holds `token` or targets it, with its weight and balance. One multicall across all ITFs. */
export async function holdersOf(token: string): Promise<EtfHolder[]> {
  const etfs = await listEtfs();
  if (!etfs.length) return [];
  const mc = new ethers.Contract(MULTICALL3, MULTICALL3_ABI, getBaseSepoliaProvider());
  const res: { success: boolean; returnData: string }[] = await mc.aggregate3(
    etfs.map((e) => ({ target: e.address, allowFailure: true, callData: vaultIface.encodeFunctionData('getAsset', [token]) })),
  );
  const decimals = findStock(token)?.decimals ?? 18;
  const out: EtfHolder[] = [];
  res.forEach((r, i) => {
    if (!r.success || r.returnData === '0x') return;
    const [a] = vaultIface.decodeFunctionResult('getAsset', r.returnData) as unknown as [{ targetWeight: bigint; balance: bigint; active: boolean }];
    if (a.targetWeight === BigInt(0) && a.balance === BigInt(0)) return;
    out.push({ etf: etfs[i], targetWeightBps: Number(a.targetWeight), balance: Number(ethers.formatUnits(a.balance, decimals)), active: a.active });
  });
  return out.sort((x, y) => y.targetWeightBps - x.targetWeightBps);
}
