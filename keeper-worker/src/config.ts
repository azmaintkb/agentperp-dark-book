import type { Address } from 'viem';

import { DEFAULT_RULES, type KeeperRules } from '../../scripts/lib/keeper-rules.ts';
import deployment from '../../deployments/bscTestnet.json' with { type: 'json' };

export const CHECK_LIQUIDATION = 1;
export const CHECK_TRIGGER = 2;
export const CHECK_TTL = 600n; // DarkPerpVault.CHECK_TTL
export const LIQ_CHECK_TTL = 120n; // DarkPerpVault.LIQ_CHECK_TTL
export const NAV_REQUEST_TTL = 600n;
export const LIQ_PRICE_DRIFT_PPM = 5_000n;
export const MAX_PRICE_AGE = 1_800n;

export const PROTOCOL_CONFIG: Address = '0xC320dd3d4e15D8E4c20dff42fE09Aa936A88b3ED';
export const MAINNET_ORACLE_V3: Address = '0xe610f13B9b701EAd414140d047D0C93BFd5e4a8F';

export const GAS_PRICE_WEI = 100_000_000n; // BSC testnet rejects tips below 0.1 gwei
export const MAX_NEW_REQUESTS_PER_PASS = 6;
export const LOCK_TTL_SECONDS = 50;
export const DEFAULT_BACKOFF_SECONDS = 2_700; // 45 min after readiness_check_timed_out

export type Deployment = {
  network: string;
  chainId: number;
  owner: Address;
  contracts: {
    asset: Address;
    registry: Address;
    oracle: Address;
    cToken: Address;
    vault: Address;
  };
  markets: { id: number; symbol: string; oracleMarketId: number }[];
};

export const DEPLOYMENT = deployment as Deployment;

export type WorkerEnv = {
  KEEPER_KV: KVNamespace;
  KEEPER_PRIVATE_KEY?: string;
  KEEPER_ENABLED?: string;
  BSC_TESTNET_RPC_URL?: string;
  MAINNET_RPC_URL?: string;
  MIRROR_FRESH_TIMESTAMPS?: string;
  ZAMA_RELAYER_URL?: string;
  ZAMA_RELAYER_API_KEY?: string;
  KEEPER_NAV_SECONDS?: string;
  KEEPER_PRICE_SECONDS?: string;
  RELAYER_BACKOFF_SECONDS?: string;
};

export function rulesFromEnv(env: { KEEPER_PRICE_SECONDS?: string }): KeeperRules {
  return { ...DEFAULT_RULES, priceEverySeconds: BigInt(env.KEEPER_PRICE_SECONDS ?? 600) };
}

export function truthy(v: string | undefined | null): boolean {
  if (!v) return false;
  const s = v.trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}
