import { formatEther, type Hex } from 'viem';

import {
  CheckPlanner,
  pricePushDue,
  priceUsable,
  type Feed,
  type KeeperRules,
} from '../../scripts/lib/keeper-rules.ts';
import { writePush, writeVault, type Chain } from './chain.ts';
import {
  CHECK_LIQUIDATION,
  CHECK_TRIGGER,
  DEPLOYMENT,
  LIQ_CHECK_TTL,
  MAX_NEW_REQUESTS_PER_PASS,
  NAV_REQUEST_TTL,
} from './config.ts';
import type { PriceSource } from './prices.ts';
import { isBackoffLabel, type RelayerClient, type RelayerResult } from './relayer.ts';
import { jobKey, loadState, saveState, type DecryptJob, type KeeperState, type PassStats } from './state.ts';
import type { KeeperKV } from './kv.ts';

export type PassDeps = {
  kv: KeeperKV;
  chain: Chain;
  relayer: RelayerClient;
  prices: PriceSource | null;
  sendEnabled: boolean;
  freshTimestamps: boolean;
  navEverySeconds: number;
  backoffSeconds: number;
  rules: KeeperRules;
  log: (line: string) => void;
  nowSeconds?: number;
};

export type PassResult = PassStats & { skipped?: string };

async function readHandle(read: () => Promise<Hex>): Promise<Hex> {
  for (let i = 0; ; i++) {
    const h = await read();
    if (BigInt(h) !== 0n || i >= 8) return h;
    await new Promise((res) => setTimeout(res, 400));
  }
}

function backoffActive(state: KeeperState, key: string, now: number) {
  return (state.backoffUntil[key] ?? 0) > now;
}

function setBackoff(state: KeeperState, key: string, now: number, seconds: number) {
  state.backoffUntil[key] = now + seconds;
}

async function ensureJob(
  deps: PassDeps,
  state: KeeperState,
  job: Omit<DecryptJob, 'submittedAt' | 'extraData'> & { extraData?: Hex },
  extraData: Hex,
  now: number,
): Promise<DecryptJob> {
  const existing = state.jobs[job.key];
  if (existing && existing.handle.toLowerCase() === job.handle.toLowerCase()) {
    if (existing.proof && existing.clear) return existing;
    if (existing.jobId) {
      const polled = await deps.relayer.poll(existing.jobId);
      return applyRelayer(deps, state, existing, polled, now);
    }
  }
  if (!deps.sendEnabled) {
    const pending: DecryptJob = {
      ...job,
      extraData,
      submittedAt: now,
    };
    deps.log(`dry-run: would submit public decrypt for ${job.key}`);
    return pending;
  }
  const submitted = await deps.relayer.submit(job.handle, extraData);
  const created: DecryptJob = { ...job, extraData, submittedAt: now };
  return applyRelayer(deps, state, created, submitted, now);
}

function applyRelayer(
  deps: PassDeps,
  state: KeeperState,
  job: DecryptJob,
  result: RelayerResult,
  now: number,
): DecryptJob {
  if (result.status === 'queued') {
    const next = { ...job, jobId: result.jobId, failLabel: undefined };
    state.jobs[job.key] = next;
    return next;
  }
  if (result.status === 'succeeded') {
    const next = { ...job, proof: result.proof, clear: result.clear.toString(), failLabel: undefined };
    state.jobs[job.key] = next;
    deps.log(`decrypt ready for ${job.key}`);
    return next;
  }
  const next = { ...job, failLabel: result.label, jobId: result.retryable ? job.jobId : undefined };
  state.jobs[job.key] = next;
  if (isBackoffLabel(result.label)) {
    setBackoff(state, job.key, now, deps.backoffSeconds);
    deps.log(`decrypt ${job.key} ${result.label}; backing off ${deps.backoffSeconds}s`);
  } else {
    deps.log(`decrypt ${job.key} failed: ${result.label} ${result.message}`);
  }
  return next;
}

export async function runPass(deps: PassDeps): Promise<PassResult> {
  const nowWall = deps.nowSeconds ?? Math.floor(Date.now() / 1000);
  const state = await loadState(deps.kv);
  const planner = new CheckPlanner(deps.rules);
  planner.restore(state.planner);

  const stats: PassStats = {
    pushed: 0,
    checks: 0,
    liquidated: 0,
    triggered: 0,
    nav: false,
    pendingJobs: 0,
    wouldSend: [],
  };

  const extraData = await deps.chain.extraData();
  const chainNow = await deps.chain.now();

  if (deps.prices) {
    stats.pushed = await mirrorPrices(deps, chainNow, stats);
  }

  const feeds = new Map<number, Feed>();
  for (const m of DEPLOYMENT.markets) feeds.set(m.id, await deps.chain.getPrices(m.oracleMarketId));

  const count = await deps.chain.positionCount();
  let newRequests = 0;

  for (let id = 1n; id <= count; id++) {
    const p = await deps.chain.getPosition(id);
    if (!p.isOpen) continue;
    const market = DEPLOYMENT.markets.find((m) => m.id === p.marketId);
    const feed = market ? feeds.get(market.id) : undefined;
    const now = await deps.chain.now();
    if (!feed || !priceUsable(feed, now)) continue;

    try {
      const liq = await handleCheck(deps, state, planner, {
        id,
        kind: 'liq',
        checkKind: CHECK_LIQUIDATION,
        due: () => planner.liquidationDue(id, p.entryPrice, p.openedAt, feed.twap, now),
        request: () => writeVault(deps.chain, 'requestLiquidationCheck', [id]),
        finalize: (bit, proof) => writeVault(deps.chain, 'finalizeLiquidation', [id, bit, proof]),
        onNo: (price, at) => planner.liquidationCleared(id, p.entryPrice, p.openedAt, price, at),
        onYes: () => {
          stats.liquidated++;
          deps.log(`position #${id} liquidated`);
        },
        extraData,
        nowWall,
        chainNow: now,
        ttl: LIQ_CHECK_TTL,
        newRequests,
        stats,
      });
      newRequests = liq.newRequests;
      if (liq.closed) continue;

      if (p.hasTrigger) {
        const levels = `${p.tpPpm}:${p.slPpm}`;
        const trig = await handleCheck(deps, state, planner, {
          id,
          kind: 'trig',
          checkKind: CHECK_TRIGGER,
          due: () => planner.triggerDue(id, p.entryPrice, p.openedAt, levels, feed, now),
          request: () => writeVault(deps.chain, 'requestTriggerCheck', [id]),
          finalize: (bit, proof) => writeVault(deps.chain, 'finalizeTrigger', [id, bit, proof]),
          onNo: (price, at) => planner.triggerCleared(id, p.entryPrice, levels, price, at),
          onYes: () => {
            stats.triggered++;
            deps.log(`position #${id} TP/SL closed`);
          },
          extraData,
          nowWall,
          chainNow: now,
          ttl: 600n,
          newRequests,
          stats,
        });
        newRequests = trig.newRequests;
      }
    } catch (err) {
      deps.log(`position #${id} skipped: ${(err as Error).message.split('\n')[0]}`);
    }
  }

  if (nowWall - state.lastNavAttemptAt >= deps.navEverySeconds) {
    stats.nav = await publishNav(deps, state, extraData, nowWall, stats);
    state.lastNavAttemptAt = nowWall;
  }

  stats.pendingJobs = Object.keys(state.jobs).length;
  state.planner = planner.snapshot();
  const balance = await deps.chain.balance();
  state.health = {
    lastPassAt: nowWall,
    lastPassOk: true,
    lastError: null,
    lastSkip: null,
    wallet: deps.chain.address,
    balanceWei: balance === null ? null : balance.toString(),
    enabled: deps.sendEnabled,
    dryRun: !deps.sendEnabled,
    stats,
  };
  await saveState(deps.kv, state);
  deps.log(
    `pass done: ${stats.pushed} prices pushed, ${stats.checks} checks, ${stats.liquidated} liquidated, ${stats.triggered} TP/SL executed, ${
      balance === null ? 'no wallet' : `${formatEther(balance)} BNB left`
    }`,
  );
  return stats;
}

async function mirrorPrices(deps: PassDeps, chainNow: bigint, stats: PassStats): Promise<number> {
  let pushed = 0;
  for (const m of DEPLOYMENT.markets) {
    try {
      const px = await deps.prices!(m.oracleMarketId);
      if (!px) {
        deps.log(`no source price for ${m.symbol}`);
        continue;
      }
      const onchain = await deps.chain.getPrices(m.oracleMarketId);
      const sourceTime = deps.freshTimestamps ? undefined : px.updatedAt;
      if (!pricePushDue(onchain, px, chainNow, deps.rules, sourceTime)) continue;
      const label = `push ${m.symbol}`;
      const sent = await deps.chain.send(label, () =>
        writePush(deps.chain, BigInt(m.oracleMarketId), px.spot, px.twap, sourceTime),
      );
      if ('skipped' in sent) stats.wouldSend.push(label);
      else pushed++;
    } catch (err) {
      deps.log(`price push for ${m.symbol} failed: ${(err as Error).message.split('\n')[0]}`);
    }
  }
  return pushed;
}

async function handleCheck(
  deps: PassDeps,
  state: KeeperState,
  _planner: CheckPlanner, // kept so callers share one planner instance with the rest of the pass
  args: {
    id: bigint;
    kind: 'liq' | 'trig';
    checkKind: number;
    due: () => boolean;
    request: () => Promise<Hex>;
    finalize: (bit: boolean, proof: Hex) => Promise<Hex>;
    onNo: (price: bigint, at: bigint) => void;
    onYes: () => void;
    extraData: Hex;
    nowWall: number;
    chainNow: bigint;
    ttl: bigint;
    newRequests: number;
    stats: PassStats;
  },
): Promise<{ newRequests: number; closed: boolean }> {
  const key = jobKey(args.kind, args.id);
  let pending = await deps.chain.getPendingCheck(args.id, args.checkKind);

  if (pending.stillValid) {
    const handle = await readHandle(async () => (await deps.chain.getPendingCheck(args.id, args.checkKind)).handle);
    pending = await deps.chain.getPendingCheck(args.id, args.checkKind);
    const job = await ensureJob(
      deps,
      state,
      {
        key,
        kind: args.kind,
        positionId: args.id.toString(),
        handle,
        requestedAt: pending.requestedAt.toString(),
        price: pending.price.toString(),
      },
      args.extraData,
      args.nowWall,
    );
    if (job.proof && job.clear !== undefined) {
      const bit = BigInt(job.clear) === 1n;
      const label = `finalize ${args.kind} #${args.id} ${bit}`;
      try {
        const sent = await deps.chain.send(label, () => args.finalize(bit, job.proof!));
        if ('skipped' in sent) {
          args.stats.wouldSend.push(label);
        } else {
          delete state.jobs[key];
          args.stats.checks++;
          if (bit) {
            args.onYes();
            return { newRequests: args.newRequests, closed: args.kind === 'liq' };
          }
          args.onNo(pending.price, pending.requestedAt);
        }
      } catch (err) {
        deps.log(`finalize ${key} failed: ${(err as Error).message.split('\n')[0]}`);
      }
    }
    return { newRequests: args.newRequests, closed: false };
  }

  // Expired or missing: drop stale job/proof.
  if (state.jobs[key]) delete state.jobs[key];

  if (backoffActive(state, key, args.nowWall)) return { newRequests: args.newRequests, closed: false };
  if (!args.due()) return { newRequests: args.newRequests, closed: false };
  if (args.newRequests >= MAX_NEW_REQUESTS_PER_PASS) {
    deps.log(`deferring ${key}: request cap reached this pass`);
    return { newRequests: args.newRequests, closed: false };
  }

  const label = `request ${args.kind} #${args.id}`;
  const sent = await deps.chain.send(label, args.request);
  if ('skipped' in sent) {
    args.stats.wouldSend.push(label);
    args.stats.checks++;
    return { newRequests: args.newRequests + 1, closed: false };
  }

  const after = await deps.chain.getPendingCheck(args.id, args.checkKind);
  const handle = await readHandle(async () => (await deps.chain.getPendingCheck(args.id, args.checkKind)).handle);
  await ensureJob(
    deps,
    state,
    {
      key,
      kind: args.kind,
      positionId: args.id.toString(),
      handle,
      requestedAt: after.requestedAt.toString(),
      price: after.price.toString(),
    },
    args.extraData,
    args.nowWall,
  );
  args.stats.checks++;
  return { newRequests: args.newRequests + 1, closed: false };
}

async function publishNav(
  deps: PassDeps,
  state: KeeperState,
  extraData: Hex,
  nowWall: number,
  stats: PassStats,
): Promise<boolean> {
  const key = jobKey('nav');
  const pending = await deps.chain.navPending();
  const requestedAt = pending ? await deps.chain.navRequestedAt() : 0n;
  const chainNow = await deps.chain.now();
  const fresh = pending && chainNow <= requestedAt + NAV_REQUEST_TTL;

  if (!fresh) {
    if (backoffActive(state, key, nowWall)) {
      deps.log(`NAV decrypt backing off until ${state.backoffUntil[key]}`);
      return false;
    }
    const sim = await deps.chain.simulateNav();
    if (!sim.ok) {
      deps.log(`NAV not due (${sim.reason})`);
      return false;
    }
    const sent = await deps.chain.send('requestNavSnapshot', () => writeVault(deps.chain, 'requestNavSnapshot', []));
    if ('skipped' in sent) {
      stats.wouldSend.push('requestNavSnapshot');
      return false;
    }
  }

  const handle = await readHandle(() => deps.chain.pendingNavHandle());
  const navRequestedAt = await deps.chain.navRequestedAt();
  const job = await ensureJob(
    deps,
    state,
    { key, kind: 'nav', handle, requestedAt: navRequestedAt.toString() },
    extraData,
    nowWall,
  );
  if (!job.proof || job.clear === undefined) return false;

  const packed = BigInt(job.clear);
  const batch = await deps.chain.pendingBatch();
  try {
    const sent = await deps.chain.send(`finalizeNavSnapshot batch ${batch}`, () =>
      writeVault(deps.chain, 'finalizeNavSnapshot', [packed, job.proof!]),
    );
    if ('skipped' in sent) {
      stats.wouldSend.push('finalizeNavSnapshot');
      return false;
    }
    delete state.jobs[key];
    const nav = packed >> 64n;
    const paid = packed & ((1n << 64n) - 1n);
    deps.log(`published NAV ${nav}, settled LP batch #${batch} (${paid} to withdrawers)`);
    return true;
  } catch (err) {
    deps.log(`NAV proof window closed before finalizing: ${(err as Error).message.split('\n')[0]}`);
    return false;
  }
}

export function shortError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.split('\n')[0].slice(0, 300);
}
