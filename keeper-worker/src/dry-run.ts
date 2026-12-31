// Read-only pass against BSC testnet. Never sends a transaction.
//
//   node --experimental-strip-types src/dry-run.ts
//
// Optional env: BSC_TESTNET_RPC_URL, MAINNET_RPC_URL, MIRROR_FRESH_TIMESTAMPS, ZAMA_RELAYER_URL.
import { createChain } from './chain.ts';
import { rulesFromEnv, truthy } from './config.ts';
import { MemoryKV } from './kv.ts';
import { runPass } from './pass.ts';
import { combinedSource, mainnetClient, mainnetOracleSource, pancakeSource } from './prices.ts';
import { createRelayer } from './relayer.ts';

const logs: string[] = [];
const log = (line: string) => {
  console.log(new Date().toISOString(), line);
  logs.push(line);
};

const kv = new MemoryKV();
const chain = createChain({
  rpcUrl: process.env.BSC_TESTNET_RPC_URL ?? 'https://bsc-testnet-rpc.publicnode.com',
  privateKey: process.env.KEEPER_PRIVATE_KEY,
  sendEnabled: false,
  log,
});
const mainnet = mainnetClient(process.env.MAINNET_RPC_URL ?? 'https://bsc-rpc.publicnode.com');
const prices = combinedSource(pancakeSource(mainnet, new Map()), mainnetOracleSource(mainnet));
const relayer = createRelayer({
  baseUrl: process.env.ZAMA_RELAYER_URL ?? 'https://relayer.testnet.zama.org',
  apiKey: process.env.ZAMA_RELAYER_API_KEY,
});

const stats = await runPass({
  kv,
  chain,
  relayer,
  prices,
  sendEnabled: false,
  freshTimestamps: truthy(process.env.MIRROR_FRESH_TIMESTAMPS ?? '1'),
  navEverySeconds: Number(process.env.KEEPER_NAV_SECONDS ?? 600),
  backoffSeconds: Number(process.env.RELAYER_BACKOFF_SECONDS ?? 2700),
  rules: rulesFromEnv({ KEEPER_PRICE_SECONDS: process.env.KEEPER_PRICE_SECONDS }),
  log,
});

console.log(JSON.stringify({ dryRun: true, sending: false, stats, logs }, null, 2));
