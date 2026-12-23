// Dark Book keeper: mirrors prices, runs 1-bit liquidation and TP/SL checks, publishes epoch NAV.
//
//   npx hardhat run scripts/keeper.ts --network <name>
//
// Env:
//   KEEPER_INTERVAL_SECONDS  loop interval (default 60; 0 = run once and exit)
//   KEEPER_PRICE_SECONDS     push each price at least this often (default 600; the vault rejects prices over 1800 s
//                            old). A move of 0.5% or more is pushed on the next pass.
//   KEEPER_NAV_SECONDS       how often to try the epoch NAV (default 600; the vault allows one per hour)
//   MAINNET_RPC_URL          BSC mainnet RPC to mirror AgentPerp V3 oracle prices (testnet/local only)
//   MIRROR_FRESH_TIMESTAMPS=1  testnet demo only: stamp mirrored prices with the current time instead of the
//                            mainnet update time, so markets whose mainnet price updates rarely stay tradable
//   NYM_ROUTE=1              route this process's traffic through the Nym mixnet (see scripts/lib/nym.ts)
import { network } from 'hardhat';
import { formatEther } from 'viem';

import { combinedSource, pancakeSource } from './lib/pools.js';
import { DEFAULT_RULES } from './lib/keeper-rules.js';
import { DarkBookKeeper, MAINNET_ORACLE_V3, loadDeployment, mainnetOracleSource } from './lib/darkbook.js';

// NYM_ROUTE=1: all traffic (RPC, Zama relayer, price reads) through the Nym mixnet; see scripts/lib/nym.ts
if (process.env.NYM_ROUTE === '1') await (await import('./lib/nym.js')).routeThroughNym('keeper');
const conn = await network.getOrCreate();
const d = loadDeployment(conn.networkName);
const [wallet] = await conn.viem.getWalletClients();

const isMainnet = d.chainId === 56;
// Testnet/local: AgentPerp markets mirror the mainnet oracle; coin and stock markets read their PancakeSwap pools.
const mirror =
  !isMainnet && process.env.MAINNET_RPC_URL
    ? combinedSource(
        pancakeSource(process.env.MAINNET_RPC_URL),
        mainnetOracleSource(process.env.MAINNET_RPC_URL, MAINNET_ORACLE_V3),
      )
    : null;
const keeper = await DarkBookKeeper.create(
  conn,
  d,
  wallet,
  mirror,
  (l) => console.log(new Date().toISOString(), l),
  Number(process.env.KEEPER_NAV_SECONDS ?? 600),
  { ...DEFAULT_RULES, priceEverySeconds: BigInt(process.env.KEEPER_PRICE_SECONDS ?? 600) },
);

const interval = Number(process.env.KEEPER_INTERVAL_SECONDS ?? 60);
console.log(
  `Dark Book keeper on ${conn.networkName} (chain ${d.chainId}), vault ${d.contracts.vault}, prices: ${mirror ? 'mirrored from mainnet' : 'on-chain oracle as-is'}`,
);
const pc = await conn.viem.getPublicClient();
for (;;) {
  try {
    const r = await keeper.runOnce();
    const balance = formatEther(await pc.getBalance({ address: wallet.account.address }));
    console.log(
      new Date().toISOString(),
      `pass done: ${r.pushed} prices pushed, ${r.checks} checks, ${r.liquidated} liquidated, ${r.triggered} TP/SL executed, ${balance} BNB left`,
    );
  } catch (err) {
    console.error(new Date().toISOString(), 'keeper pass failed:', (err as Error).message);
  }
  if (interval <= 0) break;
  await new Promise((res) => setTimeout(res, interval * 1000));
}
// The Zama SDK keeps worker threads alive; a single pass (interval 0) exits explicitly.
process.exit(0);
