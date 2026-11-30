// Owner-only StockExchange calls that keep working after the exchange is owned by an AssetLister
// (scripts/deploy-lister.mjs). If `signerAddress` owns the exchange directly the call goes straight through;
// if an AssetLister owned by `signerAddress` owns it, the call is wrapped in lister.execute(calldata).
//
//   const owner = await exchangeOwner(exchange, wallet, deployerAddress);
//   await owner.setListed(tokens, true);
import { ethers } from 'ethers';

const OWNER_FNS = ['setListed', 'setFactory', 'setAgentAuthorization', 'setMaxPriceAge', 'transferOwnership'];
const OWNER_ABI = [
  'function owner() view returns (address)',
  'function setListed(address[] tokens, bool listed)',
  'function setFactory(address factory)',
  'function setAgentAuthorization(address agent, bool authorized)',
  'function setMaxPriceAge(uint256 age)',
  'function transferOwnership(address newOwner)',
];

export async function exchangeOwner(exchange, runner, signerAddress) {
  const address = typeof exchange === 'string' ? exchange : exchange.target;
  const direct = new ethers.Contract(address, OWNER_ABI, runner);
  const owner = (await direct.owner()).toLowerCase();
  const me = signerAddress.toLowerCase();
  if (owner === me) return Object.assign(direct, { via: 'direct' });

  const lister = new ethers.Contract(owner, ['function owner() view returns (address)', 'function execute(bytes data) returns (bytes)'], runner);
  const listerOwner = await lister.owner().then((a) => a.toLowerCase(), () => null);
  if (listerOwner !== me) throw new Error(`${signerAddress} does not own the exchange (owner ${owner}) or its AssetLister`);
  const wrapped = { via: `AssetLister ${owner}`, owner: () => direct.owner() };
  for (const fn of OWNER_FNS) {
    wrapped[fn] = (...args) => {
      const overrides = args.length > direct.interface.getFunction(fn).inputs.length ? args.pop() : {};
      return lister.execute(direct.interface.encodeFunctionData(fn, args), overrides);
    };
  }
  return wrapped;
}
