/**
 * Server-only: import a Base mainnet token (e.g. one just launched on Clanker, Zora or Virtuals) so ITFs can hold it.
 *
 *   1. Gate on DEX data (DexScreener): enough liquidity and a pool old enough that its price is hard to push around.
 *      Every ITF holding the token is valued at this price, so thin or brand-new pools are refused.
 *   2. The agent key creates a Base Sepolia B-20 test copy. The deployer is its admin and only the exchange may
 *      mint/burn it, so the agent key holds no role on the token.
 *   3. Seed its price (through the PriceGuard when deployed), list it through the AssetLister, record it.
 * The price agent then keeps it priced from DexScreener (src/lib/stock-agent.ts).
 */
import { ethers } from 'ethers';
import { ASSETS, ASSET_LISTER_ADDRESS, CASH_TOKEN, DEPLOYMENT, EXCHANGE_ADDRESS, PRICE_GUARD_ADDRESS } from '@/config/base-sepolia';
import { fetchDexMarkets, type DexMarket } from '@/lib/dex-price';
import { importedAssets, type ImportedAsset } from '@/lib/imported-assets/store';
import { getB20, getStockAgentSigner, getStockExchange, toPrice8 } from '@/lib/stock-vault';
import { withAgentSigner } from '@/lib/stock-agent';

export const IMPORT_RULES = {
  minLiquidityUsd: 50_000,
  minPoolAgeDays: 3,
  minPriceUsd: 1e-6, // the exchange's 8-decimal prices are too coarse below this
} as const;

const B20_FACTORY = '0xB20f000000000000000000000000000000000000';
const SALT_PREFIX = 'beavii-import-v1';
const DECIMALS = 18;
const MINT_ROLE = ethers.id('MINT_ROLE');
const BURN_ROLE = ethers.id('BURN_ROLE');
const factoryAbi = [
  'function createB20(uint8 variant, bytes32 salt, bytes params, bytes[] initCalls) payable returns (address)',
  'function getB20Address(uint8 variant, address sender, bytes32 salt) view returns (address)',
  'function isB20Initialized(address token) view returns (bool)',
];
const b20Iface = new ethers.Interface(['function grantRole(bytes32 role, address account)', 'function updateSupplyCap(uint256 newSupplyCap)']);
const listerAbi = ['function list(address[] tokens)'];
const guardAbi = ['function setPrices(address[] tokens, uint256[] prices) returns (uint256 accepted)'];

export class ImportError extends Error {
  constructor(message: string, public status: number, public detail?: Record<string, unknown>) {
    super(message);
  }
}

export type ImportResult = { status: 'imported' | 'exists'; asset: ImportedAsset | (typeof ASSETS)[number] };

/** Why a market fails the gate, or null if it passes. */
export function gateReason(m: DexMarket | undefined, now = Date.now()): string | null {
  if (!m) return 'No DEX pool on Base found for this token (DexScreener).';
  if (m.priceUsd < IMPORT_RULES.minPriceUsd) return `Price $${m.priceUsd} is below the $${IMPORT_RULES.minPriceUsd} minimum.`;
  if (m.liquidityUsd < IMPORT_RULES.minLiquidityUsd) {
    return `Its deepest pool has $${Math.round(m.liquidityUsd).toLocaleString('en-US')} liquidity; at least $${IMPORT_RULES.minLiquidityUsd.toLocaleString('en-US')} is needed.`;
  }
  const ageDays = m.pairCreatedAt ? (now - m.pairCreatedAt) / 86_400_000 : 0;
  if (ageDays < IMPORT_RULES.minPoolAgeDays) {
    return `Its pool is ${ageDays.toFixed(1)} days old; it must be at least ${IMPORT_RULES.minPoolAgeDays} days old.`;
  }
  return null;
}

async function uniqueTestSymbol(symbol: string, mainnet: string) {
  const taken = new Set([...ASSETS.map((a) => a.testSymbol.toLowerCase()), CASH_TOKEN.symbol.toLowerCase()]);
  for (const a of await importedAssets.all()) taken.add(a.testSymbol.toLowerCase());
  const clean = symbol.replace(/[^A-Za-z0-9.]/g, '').slice(0, 10) || 'TOKEN';
  const plain = `t${clean}`;
  return taken.has(plain.toLowerCase()) ? `t${clean}-${mainnet.slice(2, 6).toUpperCase()}` : plain;
}

export async function importAsset(rawAddress: string, importedBy?: string | null): Promise<ImportResult> {
  if (!ethers.isAddress(rawAddress)) throw new ImportError('Not a valid token address.', 400);
  const mainnet = rawAddress.toLowerCase();

  const known = ASSETS.find((a) => a.mainnetAddress?.toLowerCase() === mainnet);
  if (known) return { status: 'exists', asset: known };
  const prior = (await importedAssets.all()).find((a) => a.mainnetAddress === mainnet);
  if (prior) return { status: 'exists', asset: prior };

  if (!importedAssets.enabled()) throw new ImportError('Token imports need a database; none is configured.', 503);
  if (!ASSET_LISTER_ADDRESS || !EXCHANGE_ADDRESS) throw new ImportError('Token imports are not enabled yet (AssetLister not deployed).', 503);

  const market = (await fetchDexMarkets([mainnet]).catch(() => new Map<string, DexMarket>())).get(mainnet);
  const reason = gateReason(market);
  if (reason) throw new ImportError(reason, 422, market ? { liquidityUsd: market.liquidityUsd, pairCreatedAt: market.pairCreatedAt, priceUsd: market.priceUsd } : undefined);
  const m = market!;

  return withAgentSigner(async () => {
    // Re-check under the lock: a concurrent request may have imported it while we waited.
    const again = (await importedAssets.all()).find((a) => a.mainnetAddress === mainnet);
    if (again) return { status: 'exists' as const, asset: again };

    const signer = getStockAgentSigner();
    const factory = new ethers.Contract(B20_FACTORY, factoryAbi, signer);
    const salt = ethers.id(`${SALT_PREFIX}:${mainnet}`);
    const token: string = await factory.getB20Address(0, signer.address, salt);
    const testSymbol = await uniqueTestSymbol(m.symbol, mainnet);
    const name = `${m.name} (Test)`.slice(0, 64);

    if (!(await factory.isB20Initialized(token))) {
      const params = ethers.AbiCoder.defaultAbiCoder().encode(
        ['tuple(uint8 version,string name,string symbol,address initialAdmin,uint8 decimals)'],
        [[1, name, testSymbol, DEPLOYMENT.deployer, DECIMALS]],
      );
      const initCalls = [
        b20Iface.encodeFunctionData('updateSupplyCap', [(BigInt(1) << BigInt(128)) - BigInt(1)]),
        b20Iface.encodeFunctionData('grantRole', [MINT_ROLE, EXCHANGE_ADDRESS]),
        b20Iface.encodeFunctionData('grantRole', [BURN_ROLE, EXCHANGE_ADDRESS]),
      ];
      await (await factory.createB20(0, salt, params, initCalls, { gasLimit: 600_000 })).wait();
    }

    // Price before listing, so the token is never listed without a price.
    const exchange = getStockExchange(signer);
    if ((await exchange.price(token)) === BigInt(0)) {
      const target = PRICE_GUARD_ADDRESS ? new ethers.Contract(PRICE_GUARD_ADDRESS, guardAbi, signer) : exchange;
      await (await target.setPrices([token], [toPrice8(m.priceUsd)])).wait();
    }
    if (!(await exchange.isListed(token))) {
      await (await new ethers.Contract(ASSET_LISTER_ADDRESS, listerAbi, signer).list([token])).wait();
    }

    const asset: ImportedAsset = {
      mainnetAddress: mainnet,
      address: ethers.getAddress(token),
      symbol: m.symbol,
      testSymbol,
      name: m.name,
      decimals: Number(await getB20(token).decimals()),
      iconUrl: m.imageUrl ?? null,
      importedBy: importedBy && ethers.isAddress(importedBy) ? importedBy.toLowerCase() : null,
      liquidityUsd: m.liquidityUsd,
      createdAt: new Date().toISOString(),
    };
    await importedAssets.put(asset);
    return { status: 'imported' as const, asset };
  });
}
