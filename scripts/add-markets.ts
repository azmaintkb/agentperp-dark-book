// Adds every preset market (AgentPerp + pool-priced coins and stocks) that the deployed vault doesn't have yet, by symbol, and records
// them in deployments/<network>.json. Owner only. Existing markets are left as they are.
//
//   npx hardhat run scripts/add-markets.ts --network bscTestnet
import { network } from 'hardhat';
import { parseEventLogs } from 'viem';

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
  const receipt = await pc.waitForTransactionReceipt({
    hash: await c.vault.write.addMarket([m.symbol, m.oracleMarketId, m.maxSize, m.maxOiPerSide, m.minCollateral]),
  });
  // Take the id from the receipt's MarketAdded event: a load-balanced RPC can answer marketCount() from a node
  // that hasn't seen the new block yet.
  const [added] = parseEventLogs({ abi: c.vault.abi, logs: receipt.logs, eventName: 'MarketAdded' });
  if (!added) throw new Error(`addMarket ${m.symbol}: no MarketAdded event in ${receipt.transactionHash}`);
  const id = Number(added.args.marketId);
  d.markets.push({ id, symbol: m.symbol, oracleMarketId: m.oracleMarketId });
  saveDeployment(d);
  console.log(`added market #${id} ${m.symbol} (oracle market ${m.oracleMarketId})`);
}
console.log(`markets: ${d.markets.map((m) => `${m.id}:${m.symbol}`).join(', ')}`);
