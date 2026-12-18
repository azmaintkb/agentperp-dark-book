// bStock markets: Binance's tokenized US stocks on BNB Chain (BEP-20, 1:1 backed), priced from their PancakeSwap
// USDT pools on BSC mainnet. The keeper reads each pool and pushes { spot, twap } into the price oracle the vault
// uses (MirrorPriceOracle on testnet). Prices use the AgentPerp oracle's 1e30 precision, here in USDT per share.
//
// TWAP: PancakeSwap v3 pools give a manipulation-resistant 30-minute time-weighted price through observe(). For a
// pool without enough observation history (or a v2 pool) the keeper falls back to the average of its own spot
// samples over the window, which is weaker: thin pools can be pushed around, so these markets get small caps.
import { createPublicClient, http, parseAbi, type Address } from 'viem';

import type { PriceSource } from './darkbook.js';

export type BStockMarket = {
  symbol: string;
  oracleMarketId: number;
  token: Address;
  tokenDecimals: number;
  pool: Address;
  kind: 'v3' | 'v2';
  /** whole USDT */
  maxSize: bigint;
  maxOiPerSide: bigint;
  minCollateral: bigint;
};

export const BSC_USDT: Address = '0x55d398326f99059fF775485246999027B3197955';
const USDT_DECIMALS = 18;
export const TWAP_SECONDS = 1800;

/**
 * Oracle market ids 0..2 are the AgentPerp markets; bStocks start at 10. Pools are named explicitly (never looked
 * up), because several bStock pools are empty and stuck at stale prices. Checked on BSC mainnet 2026-12-18:
 * both are PancakeSwap v3 USDT pools at the 0.25% tier with a working 30-minute observe(), about 1.2M (NVDAB) and
 * 1.6M (TSLAB) of liquidity. Caps are kept near 1% of pool depth. CRCLB, MUB and SNDKB pools are too thin for now
 * (9k-21k USDT).
 */
export const BSTOCK_MARKETS: BStockMarket[] = [
  {
    symbol: 'NVDAB',
    oracleMarketId: 10,
    token: '0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436',
    tokenDecimals: 18,
    pool: '0x8FB4243b553aC29BA088aCf00B9B7dA24bD6690C',
    kind: 'v3',
    maxSize: 10_000n,
    maxOiPerSide: 50_000n,
    minCollateral: 10n,
  },
  {
    symbol: 'TSLAB',
    oracleMarketId: 11,
    token: '0x5b1910eAaD6450E50f816082Aa078C41F10C292f',
    tokenDecimals: 18,
    pool: '0xB0f5E5400E8F0F7C242F2b7740C004f020579c41',
    kind: 'v3',
    maxSize: 15_000n,
    maxOiPerSide: 75_000n,
    minCollateral: 10n,
  },
];

const v3Abi = parseAbi([
  'function token0() view returns (address)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint32 feeProtocol, bool unlocked)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
]);
const v2Abi = parseAbi([
  'function token0() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
]);

const Q192 = 2n ** 192n;

/** 1e30-scaled USDT price of one whole share, from the raw token1/token0 ratio given as num/den. */
function scaled(ratioNum: bigint, ratioDen: bigint, stockIsToken0: boolean, tokenDecimals: number): bigint {
  // raw ratio = token1Raw / token0Raw. USDT per share (whole units) = usdtRaw/stockRaw * 10^(dec - 18).
  const [usdtNum, usdtDen] = stockIsToken0 ? [ratioNum, ratioDen] : [ratioDen, ratioNum];
  const exp = 30 + tokenDecimals - USDT_DECIMALS;
  return exp >= 0 ? (usdtNum * 10n ** BigInt(exp)) / usdtDen : usdtNum / (usdtDen * 10n ** BigInt(-exp));
}

/** A tick's raw token1/token0 ratio (1.0001^tick) as an 18-decimal fraction. */
function tickRatio(tick: number): [bigint, bigint] {
  const r = Math.pow(1.0001, tick);
  return [BigInt(Math.round(r * 1e18)), 10n ** 18n];
}

/** Price source for bStock markets; returns null for any other market id. */
export function pancakeSource(rpcUrl: string, markets: BStockMarket[] = BSTOCK_MARKETS): PriceSource {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const samples = new Map<number, { at: number; spot: bigint }[]>();
  const token0 = new Map<string, Address>();

  const rollingTwap = (id: number, spot: bigint) => {
    const now = Date.now() / 1000;
    const list = (samples.get(id) ?? []).filter((s) => s.at >= now - TWAP_SECONDS);
    list.push({ at: now, spot });
    samples.set(id, list);
    return list.reduce((a, s) => a + s.spot, 0n) / BigInt(list.length);
  };

  return async (marketId) => {
    const m = markets.find((x) => x.oracleMarketId === marketId);
    if (!m) return null;
    try {
      if (!token0.has(m.pool)) {
        token0.set(
          m.pool,
          await client.readContract({ address: m.pool, abi: m.kind === 'v3' ? v3Abi : v2Abi, functionName: 'token0' }),
        );
      }
      const stockIsToken0 = token0.get(m.pool)!.toLowerCase() === m.token.toLowerCase();

      if (m.kind === 'v2') {
        const [r0, r1] = await client.readContract({ address: m.pool, abi: v2Abi, functionName: 'getReserves' });
        const spot = scaled(r1, r0, stockIsToken0, m.tokenDecimals);
        return { spot, twap: rollingTwap(marketId, spot) };
      }

      const [sqrtPriceX96] = await client.readContract({ address: m.pool, abi: v3Abi, functionName: 'slot0' });
      const spot = scaled(sqrtPriceX96 * sqrtPriceX96, Q192, stockIsToken0, m.tokenDecimals);
      let twap: bigint;
      try {
        const [ticks] = await client.readContract({
          address: m.pool,
          abi: v3Abi,
          functionName: 'observe',
          args: [[TWAP_SECONDS, 0]],
        });
        const avgTick = Math.floor(Number(ticks[1] - ticks[0]) / TWAP_SECONDS);
        const [n, d] = tickRatio(avgTick);
        twap = scaled(n, d, stockIsToken0, m.tokenDecimals);
      } catch {
        twap = rollingTwap(marketId, spot); // not enough observation history in the pool
      }
      return { spot, twap };
    } catch {
      return null;
    }
  };
}

/** Use `first` for the markets it knows, else `second`. */
export function combinedSource(first: PriceSource, second: PriceSource): PriceSource {
  return async (marketId) => (await first(marketId)) ?? second(marketId);
}
