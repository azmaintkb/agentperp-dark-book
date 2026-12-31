import {
  createPublicClient,
  createWalletClient,
  http,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

import { ORACLE_ABI, PROTOCOL_ABI, VAULT_ABI } from './abi.ts';
import { DEPLOYMENT, GAS_PRICE_WEI, PROTOCOL_CONFIG } from './config.ts';
import { extraDataV2 } from './proof.ts';

export type PositionView = {
  id: bigint;
  marketId: number;
  openedAt: bigint;
  isOpen: boolean;
  hasTrigger: boolean;
  entryPrice: bigint;
  tpPpm: Hex;
  slPpm: Hex;
};

export type PendingCheck = {
  requestedAt: bigint;
  price: bigint;
  handle: Hex;
  stillValid: boolean;
};

export type Feed = { spot: bigint; twap: bigint; updatedAt: bigint };

export type SendResult = { hash: Hex } | { skipped: true; reason: string };

export type Chain = {
  public: PublicClient;
  wallet: WalletClient | null;
  address: Address | null;
  now(): Promise<bigint>;
  balance(): Promise<bigint | null>;
  extraData(): Promise<Hex>;
  positionCount(): Promise<bigint>;
  getPosition(id: bigint): Promise<PositionView>;
  getPendingCheck(id: bigint, kind: number): Promise<PendingCheck>;
  getPrices(oracleMarketId: number): Promise<Feed>;
  navPending(): Promise<boolean>;
  navRequestedAt(): Promise<bigint>;
  pendingNavHandle(): Promise<Hex>;
  pendingBatch(): Promise<bigint>;
  simulateNav(): Promise<{ ok: true } | { ok: false; reason: string }>;
  send(label: string, fn: () => Promise<Hex>): Promise<SendResult>;
};

function navRevertReason(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur; i++) {
    if (cur instanceof Error) {
      parts.push(cur.message);
      const named = cur as Error & { shortMessage?: string; details?: string; cause?: unknown };
      if (named.shortMessage) parts.push(named.shortMessage);
      if (named.details) parts.push(named.details);
      cur = named.cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  const msg = parts.join('\n');
  if (msg.includes('EpochNotOver')) return 'this epoch already has a NAV';
  if (msg.includes('NotEnoughActivity')) return 'epoch has too few trades to publish without isolating one';
  if (msg.includes('NavRequestPending')) return 'NAV request still pending';
  return msg.split('\n')[0] ?? 'NAV request reverted';
}

function normalizeKey(raw: string | undefined): Hex | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hex = (trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Error('KEEPER_PRIVATE_KEY is not a 32-byte hex key');
  return hex;
}

export function createChain(opts: {
  rpcUrl: string;
  privateKey?: string;
  sendEnabled: boolean;
  log: (line: string) => void;
}): Chain {
  const transport = http(opts.rpcUrl, { timeout: 12_000 });
  const publicClient = createPublicClient({ chain: bscTestnet, transport });
  let account = null as ReturnType<typeof privateKeyToAccount> | null;
  let wallet: WalletClient | null = null;
  try {
    const key = normalizeKey(opts.privateKey);
    if (key) {
      account = privateKeyToAccount(key);
      wallet = createWalletClient({ account, chain: bscTestnet, transport });
    }
  } catch (err) {
    opts.log(`keeper key rejected: ${(err as Error).message}`);
  }

  const vault = DEPLOYMENT.contracts.vault;
  const oracle = DEPLOYMENT.contracts.oracle;

  async function waitOk(hash: Hex) {
    const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 25_000 });
    if (receipt.status !== 'success') throw new Error(`tx reverted: ${hash}`);
  }

  return {
    public: publicClient,
    wallet,
    address: account?.address ?? null,
    async now() {
      return (await publicClient.getBlock()).timestamp;
    },
    async balance() {
      if (!account) return null;
      return publicClient.getBalance({ address: account.address });
    },
    async extraData() {
      const [contextId, epochId] = await publicClient.readContract({
        address: PROTOCOL_CONFIG,
        abi: PROTOCOL_ABI,
        functionName: 'getCurrentKmsContextAndEpoch',
      });
      return extraDataV2(contextId, epochId);
    },
    async positionCount() {
      return publicClient.readContract({ address: vault, abi: VAULT_ABI, functionName: 'positionCount' });
    },
    async getPosition(id) {
      const p = await publicClient.readContract({
        address: vault,
        abi: VAULT_ABI,
        functionName: 'getPosition',
        args: [id],
      });
      return {
        id,
        marketId: Number(p[1]),
        openedAt: p[2],
        isOpen: p[3],
        hasTrigger: p[4],
        entryPrice: p[5],
        tpPpm: p[10],
        slPpm: p[11],
      };
    },
    async getPendingCheck(id, kind) {
      const c = await publicClient.readContract({
        address: vault,
        abi: VAULT_ABI,
        functionName: 'getPendingCheck',
        args: [id, kind],
      });
      return { requestedAt: c[0], price: c[1], handle: c[2], stillValid: c[3] };
    },
    async getPrices(oracleMarketId) {
      const [spot, twap, updatedAt] = await publicClient.readContract({
        address: oracle,
        abi: ORACLE_ABI,
        functionName: 'getPrices',
        args: [BigInt(oracleMarketId)],
      });
      return { spot, twap, updatedAt };
    },
    async navPending() {
      return publicClient.readContract({ address: vault, abi: VAULT_ABI, functionName: 'navPending' });
    },
    async navRequestedAt() {
      return publicClient.readContract({ address: vault, abi: VAULT_ABI, functionName: 'navRequestedAt' });
    },
    async pendingNavHandle() {
      return publicClient.readContract({ address: vault, abi: VAULT_ABI, functionName: 'pendingNavHandle' });
    },
    async pendingBatch() {
      return publicClient.readContract({ address: vault, abi: VAULT_ABI, functionName: 'pendingBatch' });
    },
    async simulateNav() {
      try {
        await publicClient.simulateContract({
          address: vault,
          abi: VAULT_ABI,
          functionName: 'requestNavSnapshot',
          account: account ?? '0x0000000000000000000000000000000000000001',
        });
        return { ok: true };
      } catch (err) {
        const reason = navRevertReason(err);
        return { ok: false, reason };
      }
    },
    async send(label, fn) {
      if (!opts.sendEnabled) {
        opts.log(`dry-run: would send ${label}`);
        return { skipped: true, reason: 'sending disabled' };
      }
      if (!wallet || !account) {
        opts.log(`skip ${label}: KEEPER_PRIVATE_KEY is not set`);
        return { skipped: true, reason: 'no signing key' };
      }
      const hash = await fn();
      await waitOk(hash);
      opts.log(`sent ${label}: ${hash}`);
      return { hash };
    },
  };
}

export async function writePush(
  chain: Chain,
  oracleMarketId: bigint,
  spot: bigint,
  twap: bigint,
  sourceTime: bigint | undefined,
) {
  if (!chain.wallet || !chain.address) throw new Error('no wallet');
  const oracle = DEPLOYMENT.contracts.oracle;
  if (sourceTime === undefined) {
    return chain.wallet.writeContract({
      address: oracle,
      abi: ORACLE_ABI,
      functionName: 'push',
      args: [oracleMarketId, spot, twap],
      gasPrice: GAS_PRICE_WEI,
      account: chain.wallet.account!,
      chain: bscTestnet,
    });
  }
  return chain.wallet.writeContract({
    address: oracle,
    abi: ORACLE_ABI,
    functionName: 'pushAt',
    args: [oracleMarketId, spot, twap, sourceTime],
    gasPrice: GAS_PRICE_WEI,
    account: chain.wallet.account!,
    chain: bscTestnet,
  });
}

export async function writeVault(
  chain: Chain,
  functionName:
    | 'requestLiquidationCheck'
    | 'finalizeLiquidation'
    | 'requestTriggerCheck'
    | 'finalizeTrigger'
    | 'requestNavSnapshot'
    | 'finalizeNavSnapshot',
  args: readonly unknown[],
) {
  if (!chain.wallet) throw new Error('no wallet');
  return chain.wallet.writeContract({
    address: DEPLOYMENT.contracts.vault,
    abi: VAULT_ABI,
    functionName,
    args: args as never,
    gasPrice: GAS_PRICE_WEI,
    account: chain.wallet.account!,
    chain: bscTestnet,
  });
}
