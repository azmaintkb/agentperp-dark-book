// Pool-priced markets: big BSC coins and tokenized US stocks (BEP-20, 1:1 backed), priced from their PancakeSwap
// USDT pools on BSC mainnet. The keeper reads each pool and pushes { spot, twap } into the price oracle the vault
// uses (MirrorPriceOracle on testnet). Prices use the AgentPerp oracle's 1e30 precision, in USDT per whole token.
//
// TWAP: PancakeSwap v3 pools give a manipulation-resistant 30-minute time-weighted price through observe(). For a
// pool without enough observation history (or a v2 pool) the keeper falls back to the average of its own spot
// samples over the window, which is weaker: thin pools can be pushed around, so these markets get small caps.
import { createPublicClient, http, parseAbi, type Address } from 'viem';

import type { PriceSource } from './darkbook.js';

export type PoolMarket = {
  symbol: string;
  /** 'coin' = crypto asset, 'stock' = tokenized US stock or ETF (trades 24/7 on-chain, follows US market hours) */
  category: 'coin' | 'stock';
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
 * Oracle market ids: 0..2 are the AgentPerp markets, stocks start at 10, coins at 20. Every pool is named by
 * address and never looked up by fee tier, because several PancakeSwap pools are empty and stuck at absurd prices
 * (e.g. XRP's 0.05% pool). Checked on BSC mainnet 2026-12-18 (~04:25 UTC): all are PancakeSwap v3 USDT pools with
 * a working 30-minute observe() (cardinality >= 2000) and >= $700k TVL. Caps follow the pool's USDT side (about 1%
 * of it), not the full TVL, since that is what a trader would have to push against.
 * Too thin for now (< $500k): CRCLB, SNDKB, MUB, SOL, TWT, DOGE, ADA, PEPE, TRX, LTC, UNI, LINK, AVAX. No usable
 * USDT pool: the bStock ETFs (IBITB, ARTYB, IGVB, SOXXB), FRHCB, xStocks on BSC.
 */
export const POOL_MARKETS: PoolMarket[] = [
  // --- tokenized US stocks (bStocks) ---
  {
    symbol: 'NVDAB', // ~$1.24M TVL, 327k USDT side
    category: 'stock',
    oracleMarketId: 10,
    token: '0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436',
    tokenDecimals: 18,
    pool: '0x8FB4243b553aC29BA088aCf00B9B7dA24bD6690C', // 0.25%
    kind: 'v3',
    maxSize: 10_000n,
    maxOiPerSide: 50_000n,
    minCollateral: 10n,
  },
  {
    symbol: 'TSLAB', // ~$1.64M TVL, 1.12M USDT side
    category: 'stock',
    oracleMarketId: 11,
    token: '0x5b1910eAaD6450E50f816082Aa078C41F10C292f',
    tokenDecimals: 18,
    pool: '0xB0f5E5400E8F0F7C242F2b7740C004f020579c41', // 0.25%
    kind: 'v3',
    maxSize: 15_000n,
    maxOiPerSide: 75_000n,
    minCollateral: 10n,
  },
  // --- coins ---
  {
    symbol: 'BTC', // BTCB, ~$14.0M TVL, 1.71M USDT side
    category: 'coin',
    oracleMarketId: 20,
    token: '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c',
    tokenDecimals: 18,
    pool: '0x46Cf1cF8c69595804ba91dFdd8d6b960c9B0a7C4', // 0.05%
    kind: 'v3',
    maxSize: 15_000n,
    maxOiPerSide: 100_000n,
    minCollateral: 10n,
  },
  {
    symbol: 'BNB', // WBNB, ~$7.5M TVL, 479k USDT side
    category: 'coin',
    oracleMarketId: 21,
    token: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
    tokenDecimals: 18,
    pool: '0x36696169C63e42cd08ce11f5deeBbCeBae652050', // 0.05%
    kind: 'v3',
    maxSize: 5_000n,
    maxOiPerSide: 25_000n,
    minCollateral: 10n,
  },
  {
    symbol: 'ETH', // Binance-peg ETH, ~$2.9M TVL but only 85k USDT side
    category: 'coin',
    oracleMarketId: 22,
    token: '0x2170Ed0880ac9A755fd29B2688956BD959F933F8',
    tokenDecimals: 18,
    pool: '0xBe141893E4c6AD9272e8C04BAB7E6a10604501a5', // 0.05%
    kind: 'v3',
    maxSize: 1_000n,
    maxOiPerSide: 5_000n,
    minCollateral: 10n,
  },
  {
    symbol: 'CAKE', // ~$4.3M TVL, 423k USDT side
    category: 'coin',
    oracleMarketId: 23,
    token: '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82',
    tokenDecimals: 18,
    pool: '0x7f51c8AaA6B0599aBd16674e2b17FEc7a9f674A1', // 0.25%
    kind: 'v3',
    maxSize: 4_000n,
    maxOiPerSide: 20_000n,
    minCollateral: 10n,
  },
  {
    symbol: 'XRP', // Binance-peg XRP, ~$726k TVL, 91k USDT side
    category: 'coin',
    oracleMarketId: 24,
    token: '0x1D2F0da169ceB9fC7B3144628dB156f3F6c60dBE',
    tokenDecimals: 18,
    pool: '0x71f5a8F7d448E59B1ede00A19fE59e05d125E742', // 0.25%
    kind: 'v3',
    maxSize: 1_000n,
    maxOiPerSide: 5_000n,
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

/** 1e30-scaled USDT price of one whole token, from the raw token1/token0 ratio given as num/den. */
function scaled(ratioNum: bigint, ratioDen: bigint, baseIsToken0: boolean, tokenDecimals: number): bigint {
  // raw ratio = token1Raw / token0Raw. USDT per token (whole units) = usdtRaw/tokenRaw * 10^(dec - 18).
  const [usdtNum, usdtDen] = baseIsToken0 ? [ratioNum, ratioDen] : [ratioDen, ratioNum];
  const exp = 30 + tokenDecimals - USDT_DECIMALS;
  return exp >= 0 ? (usdtNum * 10n ** BigInt(exp)) / usdtDen : usdtNum / (usdtDen * 10n ** BigInt(-exp));
}

/** A tick's raw token1/token0 ratio (1.0001^tick) as an 18-decimal fraction. */
function tickRatio(tick: number): [bigint, bigint] {
  const r = Math.pow(1.0001, tick);
  return [BigInt(Math.round(r * 1e18)), 10n ** 18n];
}

/** Price source for pool-priced markets; returns null for any other market id. */
export function pancakeSource(rpcUrl: string, markets: PoolMarket[] = POOL_MARKETS): PriceSource {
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
      const baseIsToken0 = token0.get(m.pool)!.toLowerCase() === m.token.toLowerCase();

      if (m.kind === 'v2') {
        const [r0, r1] = await client.readContract({ address: m.pool, abi: v2Abi, functionName: 'getReserves' });
        const spot = scaled(r1, r0, baseIsToken0, m.tokenDecimals);
        return { spot, twap: rollingTwap(marketId, spot) };
      }

      const [sqrtPriceX96] = await client.readContract({ address: m.pool, abi: v3Abi, functionName: 'slot0' });
      const spot = scaled(sqrtPriceX96 * sqrtPriceX96, Q192, baseIsToken0, m.tokenDecimals);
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
        twap = scaled(n, d, baseIsToken0, m.tokenDecimals);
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
