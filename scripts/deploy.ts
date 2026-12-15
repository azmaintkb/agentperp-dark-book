// Deploys the Dark Book stack and records it in deployments/<network>.json.
//
//   Local / testnet (default): deploys TestAGC, TestAgentRegistry (self-register) and MirrorPriceOracle.
//   Mainnet-style (set all three): DARK_AGC, DARK_REGISTRY, DARK_ORACLE point at existing contracts
//   (real AGC, Binance .ai agent registry, AgentPerp oracle V3) and nothing test-only is deployed.
//
// Safety: deploying to chain 56 additionally requires CONFIRM_MAINNET_DEPLOY=YES.
import { network } from 'hardhat';
import { getAddress, type Address } from 'viem';

import { DARK_MARKETS, saveDeployment, type Deployment } from './lib/darkbook.js';

const conn = await network.getOrCreate();
const { viem } = conn;
const [deployer] = await viem.getWalletClients();
const pc = await viem.getPublicClient();
const chainId = await pc.getChainId();

if (chainId === 56 && process.env.CONFIRM_MAINNET_DEPLOY !== 'YES') {
  throw new Error('Refusing to deploy to BSC mainnet without CONFIRM_MAINNET_DEPLOY=YES');
}

const external = {
  agc: process.env.DARK_AGC,
  registry: process.env.DARK_REGISTRY,
  oracle: process.env.DARK_ORACLE,
};
const useExternal = Boolean(external.agc && external.registry && external.oracle);
if (chainId === 56 && !useExternal)
  throw new Error('Mainnet deploy must use the real AGC, registry and oracle (DARK_AGC / DARK_REGISTRY / DARK_ORACLE)');

const owner = getAddress(process.env.DARK_OWNER ?? deployer.account.address);
const feeRecipient = getAddress(process.env.DARK_FEE_RECIPIENT ?? owner);

let agc: Address, registry: Address, oracle: Address;
if (useExternal) {
  agc = getAddress(external.agc!);
  registry = getAddress(external.registry!);
  oracle = getAddress(external.oracle!);
} else {
  agc = (await viem.deployContract('TestAGC')).address;
  registry = (await viem.deployContract('TestAgentRegistry')).address;
  const mirror = await viem.deployContract('MirrorPriceOracle', [deployer.account.address]);
  await pc.waitForTransactionReceipt({ hash: await mirror.write.setReporter([deployer.account.address, true]) });
  oracle = mirror.address;
}

const cagc = await viem.deployContract('ConfidentialAGC', [agc]);
const vault = await viem.deployContract('DarkPerpVault', [
  cagc.address,
  registry,
  oracle,
  deployer.account.address,
  feeRecipient,
]);

const markets: Deployment['markets'] = [];
for (const m of DARK_MARKETS) {
  await pc.waitForTransactionReceipt({
    hash: await vault.write.addMarket([m.symbol, m.oracleMarketId, m.maxSize, m.maxOiPerSide, m.minCollateral]),
  });
  markets.push({ id: markets.length, symbol: m.symbol, oracleMarketId: m.oracleMarketId });
}
if (owner !== getAddress(deployer.account.address)) {
  // Ownable2Step: the new owner must call acceptOwnership()
  await pc.waitForTransactionReceipt({ hash: await vault.write.transferOwnership([owner]) });
}

const d: Deployment = {
  network: conn.networkName,
  chainId,
  deployedAt: new Date().toISOString(),
  owner,
  contracts: { agc, registry, oracle, cagc: cagc.address, vault: vault.address },
  markets,
};
saveDeployment(d);
console.log(JSON.stringify(d, null, 2));
