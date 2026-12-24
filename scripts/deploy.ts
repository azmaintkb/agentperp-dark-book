// Deploys the Dark Book stack and records it in deployments/<network>.json.
//
//   Collateral is USDT (through cUSDT). Trade fees split 65% LP pool / 20% AGC buyback / 10% keeper pot / 5% owner.
//   The vault pays the last 20% + 5% to an AgcFeeSplitter. On mainnet the 20% goes to an AgcBuybackBurner,
//   which buys AGC and burns it. AGC does not exist on testnet, so there it goes to DARK_BUYBACK_WALLET (default: owner).
//   DARK_FEE_RECIPIENT gets the owner's 5% (default: owner).
//   Local / testnet (default): deploys TestUSDT, TestAgentRegistry (self-register) and MirrorPriceOracle.
//   Mainnet-style (set all three): DARK_ASSET, DARK_REGISTRY, DARK_ORACLE point at existing contracts
//   (real BSC USDT, Binance .ai agent registry, AgentPerp oracle V3) and nothing test-only is deployed.
//
// Safety: deploying to chain 56 additionally requires CONFIRM_MAINNET_DEPLOY=YES.
import { network } from 'hardhat';
import { getAddress, type Address } from 'viem';

import { COLLATERAL, marketParams, saveDeployment, type Deployment } from './lib/darkbook.js';

const conn = await network.getOrCreate();
const { viem } = conn;
const [deployer] = await viem.getWalletClients();
const pc = await viem.getPublicClient();
const chainId = await pc.getChainId();

if (chainId === 56 && process.env.CONFIRM_MAINNET_DEPLOY !== 'YES') {
  throw new Error('Refusing to deploy to BSC mainnet without CONFIRM_MAINNET_DEPLOY=YES');
}

const preset = COLLATERAL;

const external = {
  asset: process.env.DARK_ASSET,
  registry: process.env.DARK_REGISTRY,
  oracle: process.env.DARK_ORACLE,
};
const useExternal = Boolean(external.asset && external.registry && external.oracle);
if (chainId === 56 && !useExternal)
  throw new Error(
    'Mainnet deploy must use the real USDT, registry and oracle (DARK_ASSET / DARK_REGISTRY / DARK_ORACLE)',
  );

const owner = getAddress(process.env.DARK_OWNER ?? deployer.account.address);
const treasury = getAddress(process.env.DARK_FEE_RECIPIENT ?? owner);

// BSC mainnet addresses for the AGC buyback, checked on-chain 2026-12-23.
const BUYBACK = {
  wbnb: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
  agc: '0x63dea5aCdbE1F27c968907D08610A5f0A0284bA6',
  v3Router: '0x1b81D678ffb9C0263b24A97847620C99d213eB14',
  v2Router: '0x10ED43C718714eb63d5aA57B78B54704E256024E',
  bnbUsd: '0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE',
  agcOracle: '0xe610f13B9b701EAd414140d047D0C93BFd5e4a8F',
} as const;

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
const agcBurner =
  chainId === 56
    ? await viem.deployContract('AgcBuybackBurner', [
        asset,
        BUYBACK.wbnb,
        BUYBACK.agc,
        BUYBACK.v3Router,
        BUYBACK.v2Router,
        BUYBACK.bnbUsd,
        BUYBACK.agcOracle,
      ])
    : null;
const buybackWallet = agcBurner?.address ?? getAddress(process.env.DARK_BUYBACK_WALLET ?? owner);
const feeSplitter = await viem.deployContract('AgcFeeSplitter', [cToken.address, owner, buybackWallet, treasury]);
const vault = await viem.deployContract('DarkPerpVault', [
  cToken.address,
  registry,
  oracle,
  deployer.account.address,
  feeSplitter.address,
]);

const markets: Deployment['markets'] = [];
for (const m of marketParams()) {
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
  contracts: {
    asset,
    registry,
    oracle,
    cToken: cToken.address,
    vault: vault.address,
    feeSplitter: feeSplitter.address,
    ...(agcBurner && { agcBurner: agcBurner.address }),
  },
  markets,
};
saveDeployment(d);
console.log(JSON.stringify(d, null, 2));
