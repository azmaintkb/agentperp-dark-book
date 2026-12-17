// Deploys the Dark Book stack and records it in deployments/<network>.json.
//
//   DARK_COLLATERAL=usdt (default) or agc picks the collateral. Trade fees split 50% burn / 45% LP / 5% owner;
//   USDT vaults send the burn share to the LP pool too. Each collateral is its own vault; deploy twice for both.
//   Local / testnet (default): deploys a test token (TestUSDT / TestAGC), TestAgentRegistry (self-register)
//   and MirrorPriceOracle.
//   Mainnet-style (set all three): DARK_ASSET, DARK_REGISTRY, DARK_ORACLE point at existing contracts
//   (real USDT or AGC, Binance .ai agent registry, AgentPerp oracle V3) and nothing test-only is deployed.
//
// Safety: deploying to chain 56 additionally requires CONFIRM_MAINNET_DEPLOY=YES.
import { network } from 'hardhat';
import { getAddress, zeroAddress, type Address } from 'viem';

import { COLLATERALS, marketParams, saveDeployment, type CollateralKind, type Deployment } from './lib/darkbook.js';

const conn = await network.getOrCreate();
const { viem } = conn;
const [deployer] = await viem.getWalletClients();
const pc = await viem.getPublicClient();
const chainId = await pc.getChainId();

if (chainId === 56 && process.env.CONFIRM_MAINNET_DEPLOY !== 'YES') {
  throw new Error('Refusing to deploy to BSC mainnet without CONFIRM_MAINNET_DEPLOY=YES');
}

const kind = (process.env.DARK_COLLATERAL ?? 'usdt').toLowerCase() as CollateralKind;
if (!(kind in COLLATERALS)) throw new Error(`DARK_COLLATERAL must be usdt or agc, got '${kind}'`);
const preset = COLLATERALS[kind];

const external = {
  asset: process.env.DARK_ASSET,
  registry: process.env.DARK_REGISTRY,
  oracle: process.env.DARK_ORACLE,
};
const useExternal = Boolean(external.asset && external.registry && external.oracle);
if (chainId === 56 && !useExternal)
  throw new Error(
    'Mainnet deploy must use the real token, registry and oracle (DARK_ASSET / DARK_REGISTRY / DARK_ORACLE)',
  );

const owner = getAddress(process.env.DARK_OWNER ?? deployer.account.address);
const feeRecipient = getAddress(process.env.DARK_FEE_RECIPIENT ?? owner);

let asset: Address, registry: Address, oracle: Address;
if (useExternal) {
  asset = getAddress(external.asset!);
  registry = getAddress(external.registry!);
  oracle = getAddress(external.oracle!);
} else {
  asset = (await viem.deployContract(preset.testToken)).address;
  registry = (await viem.deployContract('TestAgentRegistry')).address;
  const mirror = await viem.deployContract('MirrorPriceOracle', [deployer.account.address]);
  await pc.waitForTransactionReceipt({ hash: await mirror.write.setReporter([deployer.account.address, true]) });
  oracle = mirror.address;
}

const cToken = await viem.deployContract(preset.wrapper, [asset]);
// Trade fees split 50/45/5. USDT: the 50% burn share also goes to the LP pool (address 0). AGC: burned (0x...dEaD).
const burnRecipient =
  process.env.DARK_BURN_RECIPIENT ?? (kind === 'agc' ? '0x000000000000000000000000000000000000dEaD' : zeroAddress);
const vault = await viem.deployContract('DarkPerpVault', [
  cToken.address,
  registry,
  oracle,
  deployer.account.address,
  feeRecipient,
  burnRecipient as Address,
]);

const markets: Deployment['markets'] = [];
for (const m of marketParams(kind)) {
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
  collateral: kind,
  contracts: { asset, registry, oracle, cToken: cToken.address, vault: vault.address },
  markets,
};
saveDeployment(d);
console.log(JSON.stringify(d, null, 2));
