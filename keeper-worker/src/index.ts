import { formatEther } from 'viem';

import { createChain } from './chain.ts';
import { rulesFromEnv, truthy, type WorkerEnv } from './config.ts';
import { workersKV } from './kv.ts';
import { runPass, shortError } from './pass.ts';
import { combinedSource, mainnetClient, mainnetOracleSource, pancakeSource } from './prices.ts';
import { createRelayer } from './relayer.ts';
import { acquireLock, isEnabled, loadState, releaseLock, saveState } from './state.ts';

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data, jsonReplacer, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function jsonReplacer(_k: string, v: unknown) {
  return typeof v === 'bigint' ? v.toString() : v;
}

function logLine(line: string) {
  console.log(new Date().toISOString(), line);
}

async function makeDeps(env: WorkerEnv, sendEnabled: boolean) {
  const kv = workersKV(env.KEEPER_KV);
  const logs: string[] = [];
  const log = (line: string) => {
    logLine(line);
    logs.push(line);
  };
  const chain = createChain({
    rpcUrl: env.BSC_TESTNET_RPC_URL ?? 'https://bsc-testnet-rpc.publicnode.com',
    privateKey: env.KEEPER_PRIVATE_KEY,
    sendEnabled,
    log,
  });
  const mainnet = mainnetClient(env.MAINNET_RPC_URL ?? 'https://bsc-rpc.publicnode.com');
  const token0 = new Map<string, `0x${string}`>();
  const prices = combinedSource(pancakeSource(mainnet, token0), mainnetOracleSource(mainnet));
  const relayer = createRelayer({
    baseUrl: env.ZAMA_RELAYER_URL ?? 'https://relayer.testnet.zama.org',
    apiKey: env.ZAMA_RELAYER_API_KEY,
  });
  return {
    kv,
    logs,
    deps: {
      kv,
      chain,
      relayer,
      prices,
      sendEnabled,
      freshTimestamps: truthy(env.MIRROR_FRESH_TIMESTAMPS ?? '1'),
      navEverySeconds: Number(env.KEEPER_NAV_SECONDS ?? 600),
      backoffSeconds: Number(env.RELAYER_BACKOFF_SECONDS ?? 2700),
      rules: rulesFromEnv(env),
      log,
    },
  };
}

async function cronPass(env: WorkerEnv) {
  const kv = workersKV(env.KEEPER_KV);
  const enabled = await isEnabled(kv, env.KEEPER_ENABLED);
  const now = Math.floor(Date.now() / 1000);
  if (!(await acquireLock(kv, now))) {
    logLine('skip pass: previous invocation still holds the lock');
    return;
  }
  try {
    if (!enabled) {
      const { deps } = await makeDeps(env, false);
      const balance = await deps.chain.balance();
      const state = await loadState(kv);
      state.health = {
        ...state.health,
        lastPassAt: now,
        lastPassOk: true,
        lastError: null,
        lastSkip: 'KEEPER_ENABLED is false; cron did not send',
        wallet: deps.chain.address,
        balanceWei: balance === null ? null : balance.toString(),
        enabled: false,
        dryRun: true,
      };
      await saveState(kv, state);
      logLine('cron skipped: keeper disabled');
      return;
    }
    const { deps } = await makeDeps(env, true);
    await runPass(deps);
  } catch (err) {
    const state = await loadState(kv);
    state.health.lastPassAt = now;
    state.health.lastPassOk = false;
    state.health.lastError = shortError(err);
    await saveState(kv, state);
    logLine(`keeper pass failed: ${shortError(err)}`);
  } finally {
    await releaseLock(kv);
  }
}

async function healthPayload(env: WorkerEnv) {
  const kv = workersKV(env.KEEPER_KV);
  const enabled = await isEnabled(kv, env.KEEPER_ENABLED);
  const state = await loadState(kv);
  let wallet = state.health.wallet;
  let balanceWei = state.health.balanceWei;
  try {
    const chain = createChain({
      rpcUrl: env.BSC_TESTNET_RPC_URL ?? 'https://bsc-testnet-rpc.publicnode.com',
      privateKey: env.KEEPER_PRIVATE_KEY,
      sendEnabled: false,
      log: () => undefined,
    });
    wallet = chain.address;
    const bal = await chain.balance();
    if (bal !== null) balanceWei = bal.toString();
  } catch {
    // Health still returns the last stored snapshot if RPC is down.
  }
  return {
    ok: state.health.lastPassOk !== false,
    worker: 'darkbook-keeper',
    enabled,
    lastPassAt: state.health.lastPassAt,
    lastError: state.health.lastError,
    lastSkip: state.health.lastSkip,
    wallet,
    balanceWei,
    balanceBnb: balanceWei ? formatEther(BigInt(balanceWei)) : null,
  };
}

export default {
  async scheduled(_event: ScheduledEvent, env: WorkerEnv, ctx: ExecutionContext) {
    ctx.waitUntil(cronPass(env));
  },

  async fetch(req: Request, env: WorkerEnv) {
    const url = new URL(req.url);
    if (req.method !== 'GET') return json({ error: 'method not allowed' }, 405);

    if (url.pathname === '/health') return json(await healthPayload(env));

    if (url.pathname === '/status' || url.pathname === '/stats.json') {
      const kv = workersKV(env.KEEPER_KV);
      const state = await loadState(kv);
      const health = await healthPayload(env);
      return json({
        ...health,
        dryRun: !health.enabled,
        stats: state.health.stats,
        pendingJobs: Object.values(state.jobs).map((j) => ({
          key: j.key,
          kind: j.kind,
          positionId: j.positionId ?? null,
          handle: j.handle,
          jobId: j.jobId ?? null,
          requestedAt: j.requestedAt,
          ready: Boolean(j.proof),
          failLabel: j.failLabel ?? null,
        })),
        backoffUntil: state.backoffUntil,
        lastNavAttemptAt: state.lastNavAttemptAt,
      });
    }

    if (url.pathname === '/dry-run') {
      const { deps, logs } = await makeDeps(env, false);
      try {
        const stats = await runPass(deps);
        return json({ ok: true, dryRun: true, sending: false, stats, logs });
      } catch (err) {
        return json({ ok: false, dryRun: true, sending: false, error: shortError(err), logs }, 500);
      }
    }

    return json({ error: 'not found', endpoints: ['/health', '/status', '/stats.json', '/dry-run'] }, 404);
  },
};
