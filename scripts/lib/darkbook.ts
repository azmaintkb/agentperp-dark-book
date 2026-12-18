// Shared helpers for Dark Book scripts: deployment records, agent actions and the keeper loop.
// Every script runs through Hardhat, so the same code encrypts/decrypts against the in-process
// cleartext FHEVM (local) and the real Zama relayer + KMS (BSC testnet).
import fs from 'node:fs';
import path from 'node:path';

import type { NetworkConnection } from 'hardhat/types/network';
import { getAddress, type Address, type Hex } from 'viem';

import { POOL_MARKETS } from './pools.js';
import { encryptInputs, publicDecrypt, userDecrypt } from './fhe.js';

export type Deployment = {
  network: string;
  chainId: number;
  deployedAt: string;
  owner: Address;
  contracts: {
    asset: Address; // public collateral token (USDT)
    registry: Address;
    oracle: Address;
    cToken: Address; // its ERC-7984 confidential wrapper (cUSDT)
    vault: Address;
  };
  markets: { id: number; symbol: string; oracleMarketId: number }[];
};

export const DEPLOYMENTS_DIR = path.resolve(import.meta.dirname, '..', '..', 'deployments');

export function deploymentPath(networkName: string) {
  return path.join(DEPLOYMENTS_DIR, `${networkName}.json`);
}

export function saveDeployment(d: Deployment) {
  fs.mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  fs.writeFileSync(deploymentPath(d.network), JSON.stringify(d, null, 2) + '\n');
}

export function loadDeployment(networkName: string): Deployment {
  const file = deploymentPath(networkName);
  if (!fs.existsSync(file))
    throw new Error(`No Dark Book deployment for '${networkName}' (${file}). Run scripts/deploy.ts first.`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Deployment;
}

/**
 * Collateral: USDT through its confidential wrapper cUSDT (6 decimals).
 * `unit` = confidential units per whole USDT; market sizes below are in whole USDT.
 */
export const COLLATERAL = {
  symbol: 'USDT',
  testToken: 'TestUSDT',
  wrapper: 'ConfidentialUSDT',
  unit: 1_000_000n,
  markets: [
    { symbol: 'AGCBNB', oracleMarketId: 0, maxSize: 100_000n, maxOiPerSide: 1_000_000n, minCollateral: 10n },
    { symbol: 'AIBNB', oracleMarketId: 1, maxSize: 250_000n, maxOiPerSide: 2_500_000n, minCollateral: 10n },
    { symbol: 'STARSAIBNB', oracleMarketId: 2, maxSize: 100_000n, maxOiPerSide: 1_000_000n, minCollateral: 10n },
  ],
} as const;

/** Market params (AgentPerp markets, then pool-priced coins and stocks) in confidential units, ready for `addMarket`. */
export function marketParams() {
  const c = COLLATERAL;
  const all = [
    ...c.markets,
    ...POOL_MARKETS.map(({ symbol, oracleMarketId, maxSize, maxOiPerSide, minCollateral }) => ({
      symbol,
      oracleMarketId,
      maxSize,
      maxOiPerSide,
      minCollateral,
    })),
  ];
  return all.map((m) => ({
    ...m,
    maxSize: m.maxSize * c.unit,
    maxOiPerSide: m.maxOiPerSide * c.unit,
    minCollateral: m.minCollateral * c.unit,
  }));
}

export type Wallet = Awaited<ReturnType<NetworkConnection['viem']['getWalletClients']>>[number];

export async function contractsFor(conn: NetworkConnection, d: Deployment, wallet?: Wallet) {
  const opts = wallet ? { client: { wallet } } : undefined;
  return {
    // The test tokens' ABI covers the ERC-20 calls used here (faucet only exists on testnet).
    asset: await conn.viem.getContractAt('TestUSDT', d.contracts.asset, opts),
    registry: await conn.viem.getContractAt('TestAgentRegistry', d.contracts.registry, opts),
    oracle: await conn.viem.getContractAt('MirrorPriceOracle', d.contracts.oracle, opts),
    cToken: await conn.viem.getContractAt('ConfidentialUSDT', d.contracts.cToken, opts),
    vault: await conn.viem.getContractAt('DarkPerpVault', d.contracts.vault, opts),
  };
}

export type Contracts = Awaited<ReturnType<typeof contractsFor>>;

/**
 * Read a handle that a just-confirmed transaction stored. Load-balanced public RPCs can answer from a node that
 * hasn't seen that block yet and return the zero handle, so retry for up to ~15 s.
 */
async function readHandle(read: () => Promise<Hex>): Promise<Hex> {
  for (let i = 0; ; i++) {
    const h = await read();
    if (BigInt(h) !== 0n || i >= 15) return h;
    await new Promise((res) => setTimeout(res, 1_000));
  }
}

async function waitTx(conn: NetworkConnection, hash: Hex) {
  const pc = await conn.viem.getPublicClient();
  const receipt = await pc.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`tx reverted: ${hash}`);
  return receipt;
}

// ---------------------------------------------------------------------------
// Agent side
// ---------------------------------------------------------------------------

export type Order = { marketId: number; isLong: boolean; collateral: bigint; leverage: number };

export class DarkBookAgent {
  constructor(
    readonly conn: NetworkConnection,
    readonly d: Deployment,
    readonly wallet: Wallet,
    readonly c: Contracts,
  ) {}

  static async create(conn: NetworkConnection, d: Deployment, wallet: Wallet) {
    return new DarkBookAgent(conn, d, wallet, await contractsFor(conn, d, wallet));
  }

  get address(): Address {
    return this.wallet.account.address;
  }

  /** Register as a test agent, take faucet tokens, wrap them and approve the vault as operator. */
  async onboard(handle: string, wrapWholeTokens: bigint) {
    if ((await this.c.registry.read.balanceOf([this.address])) === 0n) {
      await waitTx(this.conn, await this.c.registry.write.register([handle]));
    }
    await waitTx(this.conn, await this.c.asset.write.faucet());
    const amount = wrapWholeTokens * 10n ** 18n;
    await waitTx(this.conn, await this.c.asset.write.approve([this.d.contracts.cToken, amount]));
    await waitTx(this.conn, await this.c.cToken.write.wrap([this.address, amount]));
    const until = Math.floor(Date.now() / 1000) + 30 * 86_400;
    await waitTx(this.conn, await this.c.cToken.write.setOperator([this.d.contracts.vault, until]));
  }

  async open(o: Order): Promise<bigint> {
    const { handles: h, inputProof } = await encryptInputs(
      this.conn,
      [
        { type: 'bool', value: o.isLong },
        { type: 'uint64', value: o.collateral },
        { type: 'uint8', value: o.leverage },
      ],
      this.d.contracts.vault,
      this.address,
    );
    await waitTx(
      this.conn,
      await this.c.vault.write.openPosition([BigInt(o.marketId), h[0], h[1], h[2], inputProof as Hex], {
        value: await this.c.vault.read.execFeeBnb(), // flat BNB execution fee, same for every order
      }),
    );
    const ids = await this.c.vault.read.positionsOf([this.address]);
    return ids[ids.length - 1];
  }

  /** tp/sl as percentages of entry price (e.g. 5 = 5%). 0 disables. */
  async setTpSl(positionId: bigint, tpPct: number, slPct: number) {
    const { handles: h, inputProof } = await encryptInputs(
      this.conn,
      [
        { type: 'uint64', value: BigInt(Math.round(tpPct * 10_000)) },
        { type: 'uint64', value: BigInt(Math.round(slPct * 10_000)) },
      ],
      this.d.contracts.vault,
      this.address,
    );
    await waitTx(this.conn, await this.c.vault.write.setTpSl([positionId, h[0], h[1], inputProof as Hex]));
  }

  async grantViewer(positionId: bigint, viewer: Address) {
    await waitTx(this.conn, await this.c.vault.write.grantViewer([positionId, viewer]));
  }

  async close(positionId: bigint) {
    await waitTx(this.conn, await this.c.vault.write.closePosition([positionId]));
  }

  /** Confidential collateral balance in units (decrypted by this agent). */
  async balance(): Promise<bigint> {
    const handle = (await this.c.cToken.read.confidentialBalanceOf([this.address])) as Hex;
    if (BigInt(handle) === 0n) return 0n; // never received any
    const [v] = await userDecrypt(this.conn, [handle], this.d.contracts.cToken, this.address);
    return BigInt(v as bigint);
  }
}

/** Decrypt a position as `viewer` (the trader or a granted wallet). Throws if the viewer has no ACL access. */
export async function decryptPosition(conn: NetworkConnection, d: Deployment, positionId: bigint, viewer: Address) {
  const vault = await conn.viem.getContractAt('DarkPerpVault', d.contracts.vault);
  const p = await vault.read.getPosition([positionId]);
  const [isLong, size, collateral, maxProfit] = await userDecrypt(
    conn,
    [p[6], p[7], p[8], p[9]] as Hex[],
    d.contracts.vault,
    viewer,
  );
  return {
    id: positionId,
    trader: getAddress(p[0]),
    marketId: Number(p[1]),
    isOpen: p[3],
    entryPrice: p[5],
    isLong: Boolean(isLong),
    size: BigInt(size as bigint),
    collateral: BigInt(collateral as bigint),
    maxProfit: BigInt(maxProfit as bigint),
  };
}

/** What anyone can read from the chain about a position: no side, no size, no margin. */
export async function publicPosition(conn: NetworkConnection, d: Deployment, positionId: bigint) {
  const vault = await conn.viem.getContractAt('DarkPerpVault', d.contracts.vault);
  const p = await vault.read.getPosition([positionId]);
  return {
    id: positionId,
    trader: getAddress(p[0]),
    marketId: Number(p[1]),
    openedAt: Number(p[2]),
    isOpen: p[3],
    hasTrigger: p[4],
    entryPrice: p[5],
    sealed: { isLong: p[6], size: p[7], collateral: p[8] },
  };
}

// ---------------------------------------------------------------------------
// Keeper side
// ---------------------------------------------------------------------------

/** DarkPerpVault.CheckKind values */
export const CHECK_LIQUIDATION = 1;
export const CHECK_TRIGGER = 2;

/** updatedAt: the source oracle's own update time (unix seconds), kept so stale mainnet prices stay stale. */
export type PriceSource = (
  oracleMarketId: number,
) => Promise<{ spot: bigint; twap: bigint; updatedAt?: bigint } | null>;

export type KeeperLog = (line: string) => void;

export class DarkBookKeeper {
  private lastNavRequestAt = 0;

  constructor(
    readonly conn: NetworkConnection,
    readonly d: Deployment,
    readonly c: Contracts,
    readonly prices: PriceSource | null,
    readonly log: KeeperLog = (l) => console.log(l),
    readonly navEverySeconds = 600,
  ) {}

  static async create(
    conn: NetworkConnection,
    d: Deployment,
    wallet: Wallet,
    prices: PriceSource | null,
    log?: KeeperLog,
    navEverySeconds?: number,
  ) {
    return new DarkBookKeeper(conn, d, await contractsFor(conn, d, wallet), prices, log, navEverySeconds);
  }

  /** One full pass: mirror prices, check every open position, publish NAV when due. */
  async runOnce(nowSeconds = Math.floor(Date.now() / 1000)) {
    if (this.prices) await this.mirrorPrices();
    const count = await this.c.vault.read.positionCount();
    let liquidated = 0;
    let triggered = 0;
    for (let id = 1n; id <= count; id++) {
      const p = await this.c.vault.read.getPosition([id]);
      if (!p[3]) continue;
      try {
        if (await this.checkLiquidation(id)) {
          liquidated++;
          continue;
        }
        if (p[4] && (await this.checkTrigger(id))) triggered++;
      } catch (err) {
        // One position's failure (e.g. a stale price on its market) must not stop the rest of the pass.
        this.log(`  keeper: position #${id} skipped: ${(err as Error).message.split('\n')[0]}`);
      }
    }
    if (nowSeconds - this.lastNavRequestAt >= this.navEverySeconds) {
      await this.publishNav();
      this.lastNavRequestAt = nowSeconds;
    }
    return { liquidated, triggered };
  }

  async mirrorPrices() {
    for (const m of this.d.markets) {
      const px = await this.prices!(m.oracleMarketId);
      if (!px) continue;
      const id = BigInt(m.oracleMarketId);
      await waitTx(
        this.conn,
        px.updatedAt === undefined || process.env.MIRROR_FRESH_TIMESTAMPS === '1'
          ? await this.c.oracle.write.push([id, px.spot, px.twap])
          : await this.c.oracle.write.pushAt([id, px.spot, px.twap, px.updatedAt]),
      );
    }
  }

  /** Request the 1-bit liquidation check, fetch its public decryption + KMS proof, finalize. */
  async checkLiquidation(id: bigint): Promise<boolean> {
    if (!(await this.c.vault.read.getPendingCheck([id, CHECK_LIQUIDATION]))[3]) {
      await waitTx(this.conn, await this.c.vault.write.requestLiquidationCheck([id]));
    }
    const { result, proof } = await this.decryptCheck(id, CHECK_LIQUIDATION);
    await waitTx(this.conn, await this.c.vault.write.finalizeLiquidation([id, result, proof]));
    if (result) this.log(`  keeper: position #${id} was under maintenance margin -> liquidated`);
    return result;
  }

  async checkTrigger(id: bigint): Promise<boolean> {
    if (!(await this.c.vault.read.getPendingCheck([id, CHECK_TRIGGER]))[3]) {
      await waitTx(this.conn, await this.c.vault.write.requestTriggerCheck([id]));
    }
    const { result, proof } = await this.decryptCheck(id, CHECK_TRIGGER);
    await waitTx(this.conn, await this.c.vault.write.finalizeTrigger([id, result, proof]));
    if (result) this.log(`  keeper: position #${id} hit its encrypted TP/SL -> closed`);
    return result;
  }

  private async decryptCheck(id: bigint, kind: number) {
    const handle = await readHandle(async () => (await this.c.vault.read.getPendingCheck([id, kind]))[2] as Hex);
    const dec = await publicDecrypt(this.conn, handle);
    return { result: Boolean(dec.value), proof: dec.proof };
  }

  /**
   * Publish the epoch NAV and settle the queued LP batch. The vault allows one snapshot per epoch, and only when
   * the epoch mixed several trades (or none), so most calls between epochs are a cheap no-op.
   * Returns true when a NAV was published.
   */
  async publishNav() {
    const pendingFresh = await this.navRequestStillOpen();
    if (!pendingFresh) {
      try {
        await this.c.vault.simulate.requestNavSnapshot();
      } catch (err) {
        const msg = (err as Error).message;
        const why = msg.includes('EpochNotOver')
          ? 'this epoch already has a NAV'
          : msg.includes('NotEnoughActivity')
            ? 'epoch has too few trades to publish without isolating one'
            : msg.split('\n')[0];
        this.log(`  keeper: NAV not due (${why})`);
        return false;
      }
      await waitTx(this.conn, await this.c.vault.write.requestNavSnapshot());
    }
    const batch = await this.c.vault.read.pendingBatch();
    const handle = await readHandle(async () => (await this.c.vault.read.pendingNavHandle()) as Hex);
    const dec = await publicDecrypt(this.conn, handle);
    const packed = BigInt(dec.value as bigint);
    try {
      await waitTx(this.conn, await this.c.vault.write.finalizeNavSnapshot([packed, dec.proof]));
    } catch {
      this.log('  keeper: NAV proof window closed before finalizing; the next pass re-requests the same batch');
      return false;
    }
    const nav = packed >> 64n;
    const paid = packed & ((1n << 64n) - 1n);
    this.log(`  keeper: published NAV ${fmtUnits(nav)}, settled LP batch #${batch} (${fmtUnits(paid)} to withdrawers)`);
    return true;
  }

  private async navRequestStillOpen() {
    if (!(await this.c.vault.read.navPending())) return false;
    const requestedAt = await this.c.vault.read.navRequestedAt();
    const ttl = await this.c.vault.read.NAV_REQUEST_TTL();
    const block = await (await this.conn.viem.getPublicClient()).getBlock();
    return block.timestamp <= requestedAt + ttl;
  }
}

/** Reads live prices from AgentPerp's mainnet oracle (public data) to mirror onto testnet/local. */
export function mainnetOracleSource(rpcUrl: string, oracleV3: Address): PriceSource {
  return async (marketId) => {
    const { createPublicClient, http, parseAbi } = await import('viem');
    const client = createPublicClient({ transport: http(rpcUrl) });
    try {
      const [spot, twap, updatedAt] = await client.readContract({
        address: oracleV3,
        abi: parseAbi(['function getPrices(uint256) view returns (uint256,uint256,uint256)']),
        functionName: 'getPrices',
        args: [BigInt(marketId)],
      });
      return { spot, twap, updatedAt };
    } catch {
      return null;
    }
  };
}

export const MAINNET_ORACLE_V3: Address = '0xe610f13B9b701EAd414140d047D0C93BFd5e4a8F';

export function fmtSide(isLong: boolean) {
  return isLong ? 'LONG ' : 'SHORT';
}

/** Format confidential units as whole tokens, e.g. "1,234.5 USDT". */
export function fmtUnits(units: bigint) {
  const c = COLLATERAL;
  const whole = Number(units) / Number(c.unit);
  return `${whole.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${c.symbol}`;
}
