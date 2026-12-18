// Adds every preset market (AgentPerp + pool-priced coins and stocks) that the deployed vault doesn't have yet, by symbol, and records
// them in deployments/<network>.json. Owner only. Existing markets are left as they are.
//
//   npx hardhat run scripts/add-markets.ts --network bscTestnet
import { network } from 'hardhat';

import { contractsFor, loadDeployment, marketParams, saveDeployment } from './lib/darkbook.js';

const conn = await network.getOrCreate();
const d = loadDeployment(conn.networkName);
if (d.chainId === 56 && process.env.CONFIRM_MAINNET_DEPLOY !== 'YES')
  throw new Error('Refusing to add markets on BSC mainnet without CONFIRM_MAINNET_DEPLOY=YES');
const [wallet] = await conn.viem.getWalletClients();
const c = await contractsFor(conn, d, wallet);
const pc = await conn.viem.getPublicClient();

const have = new Set(d.markets.map((m) => m.symbol));
for (const m of marketParams()) {
  if (have.has(m.symbol)) continue;
  const id = Number(await c.vault.read.marketCount());
  await pc.waitForTransactionReceipt({
    hash: await c.vault.write.addMarket([m.symbol, m.oracleMarketId, m.maxSize, m.maxOiPerSide, m.minCollateral]),
  });
  d.markets.push({ id, symbol: m.symbol, oracleMarketId: m.oracleMarketId });
  saveDeployment(d);
  console.log(`added market #${id} ${m.symbol} (oracle market ${m.oracleMarketId})`);
}
console.log(`markets: ${d.markets.map((m) => `${m.id}:${m.symbol}`).join(', ')}`);
