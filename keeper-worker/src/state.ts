import type { Hex } from 'viem';

import type { CheckPlannerSnapshot } from '../../scripts/lib/keeper-rules.ts';
import { getJSON, putJSON, type KeeperKV } from './kv.ts';

export type JobKind = 'liq' | 'trig' | 'nav';

export type DecryptJob = {
  key: string;
  kind: JobKind;
  positionId?: string;
  handle: Hex;
  jobId?: string;
  extraData: Hex;
  requestedAt: string;
  price?: string;
  submittedAt: number;
  proof?: Hex;
  clear?: string;
  failLabel?: string;
};

export type HealthState = {
  lastPassAt: number | null;
  lastPassOk: boolean;
  lastError: string | null;
  lastSkip: string | null;
  wallet: string | null;
  balanceWei: string | null;
  enabled: boolean;
  dryRun: boolean;
  stats: PassStats | null;
};

export type PassStats = {
  pushed: number;
  checks: number;
  liquidated: number;
  triggered: number;
  nav: boolean;
  pendingJobs: number;
  wouldSend: string[];
};

export type KeeperState = {
  planner: CheckPlannerSnapshot | null;
  jobs: Record<string, DecryptJob>;
  backoffUntil: Record<string, number>;
  lastNavAttemptAt: number;
  token0: Record<string, string>;
  health: HealthState;
};

const STATE_KEY = 'keeper:state';
const ENABLED_KEY = 'keeper:enabled';
const LOCK_KEY = 'keeper:lock';

export function emptyHealth(): HealthState {
  return {
    lastPassAt: null,
    lastPassOk: true,
    lastError: null,
    lastSkip: null,
    wallet: null,
    balanceWei: null,
    enabled: false,
    dryRun: true,
    stats: null,
  };
}

export function emptyState(): KeeperState {
  return {
    planner: null,
    jobs: {},
    backoffUntil: {},
    lastNavAttemptAt: 0,
    token0: {},
    health: emptyHealth(),
  };
}

export async function loadState(kv: KeeperKV): Promise<KeeperState> {
  return (await getJSON<KeeperState>(kv, STATE_KEY)) ?? emptyState();
}

export async function saveState(kv: KeeperKV, state: KeeperState) {
  await putJSON(kv, STATE_KEY, state);
}

/** KV flag overrides the env var when set. Unset KV + unset/false env = disabled. */
export async function isEnabled(kv: KeeperKV, envFlag: string | undefined): Promise<boolean> {
  const kvFlag = await kv.get(ENABLED_KEY);
  if (kvFlag !== null && kvFlag !== '') {
    const s = kvFlag.trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'yes' || s === 'on';
  }
  const s = (envFlag ?? 'false').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

export async function acquireLock(kv: KeeperKV, now: number, ttl = 50): Promise<boolean> {
  const held = await kv.get(LOCK_KEY);
  if (held && Number(held) > now) return false;
  await kv.put(LOCK_KEY, String(now + ttl), { expirationTtl: ttl + 10 });
  return true;
}

export async function releaseLock(kv: KeeperKV) {
  await kv.delete(LOCK_KEY);
}

export function jobKey(kind: JobKind, positionId?: bigint): string {
  return kind === 'nav' ? 'nav' : `${kind}:${positionId}`;
}
