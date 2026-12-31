import { createPublicClient, http, parseAbi, type Address, type PublicClient } from 'viem';

import { MAINNET_ORACLE_V3 } from './config.ts';
import { MAINNET_ORACLE_ABI } from './abi.ts';

export type LivePrice = { spot: bigint; twap: bigint; updatedAt?: bigint };
export type PriceSource = (oracleMarketId: number) => Promise<LivePrice | null>;

type PoolMarket = {
  symbol: string;
  oracleMarketId: number;
  token: Address;
  tokenDecimals: number;
  pool: Address;
};

const USDT_DECIMALS = 18;
const TWAP_SECONDS = 1800;
const Q192 = 2n ** 192n;

/** Same named PancakeSwap v3 USDT pools as scripts/lib/pools.ts. */
const POOL_MARKETS: PoolMarket[] = [
  {
    symbol: 'NVDAB',
    oracleMarketId: 10,
    token: '0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436',
    tokenDecimals: 18,
    pool: '0x8FB4243b553aC29BA088aCf00B9B7dA24bD6690C',
  },
  {
    symbol: 'TSLAB',
    oracleMarketId: 11,
    token: '0x5b1910eAaD6450E50f816082Aa078C41F10C292f',
    tokenDecimals: 18,
    pool: '0xB0f5E5400E8F0F7C242F2b7740C004f020579c41',
  },
  {
    symbol: 'BTC',
    oracleMarketId: 20,
    token: '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c',
    tokenDecimals: 18,
    pool: '0x46Cf1cF8c69595804ba91dFdd8d6b960c9B0a7C4',
  },
  {
    symbol: 'BNB',
    oracleMarketId: 21,
    token: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
    tokenDecimals: 18,
    pool: '0x36696169C63e42cd08ce11f5deeBbCeBae652050',
  },
  {
    symbol: 'ETH',
    oracleMarketId: 22,
    token: '0x2170Ed0880ac9A755fd29B2688956BD959F933F8',
    tokenDecimals: 18,
    pool: '0xBe141893E4c6AD9272e8C04BAB7E6a10604501a5',
  },
  {
    symbol: 'CAKE',
    oracleMarketId: 23,
    token: '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82',
    tokenDecimals: 18,
    pool: '0x7f51c8AaA6B0599aBd16674e2b17FEc7a9f674A1',
  },
  {
    symbol: 'XRP',
    oracleMarketId: 24,
    token: '0x1D2F0da169ceB9fC7B3144628dB156f3F6c60dBE',
    tokenDecimals: 18,
    pool: '0x71f5a8F7d448E59B1ede00A19fE59e05d125E742',
  },
];

const v3Abi = parseAbi([
  'function token0() view returns (address)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint32 feeProtocol, bool unlocked)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
]);

function scaled(ratioNum: bigint, ratioDen: bigint, baseIsToken0: boolean, tokenDecimals: number): bigint {
  const [usdtNum, usdtDen] = baseIsToken0 ? [ratioNum, ratioDen] : [ratioDen, ratioNum];
  const exp = 30 + tokenDecimals - USDT_DECIMALS;
  return exp >= 0 ? (usdtNum * 10n ** BigInt(exp)) / usdtDen : usdtNum / (usdtDen * 10n ** BigInt(-exp));
}

function tickRatio(tick: number): [bigint, bigint] {
  const r = Math.pow(1.0001, tick);
  return [BigInt(Math.round(r * 1e18)), 10n ** 18n];
}

export function pancakeSource(client: PublicClient, token0Cache: Map<string, Address>): PriceSource {
  return async (marketId) => {
    const m = POOL_MARKETS.find((x) => x.oracleMarketId === marketId);
    if (!m) return null;
    try {
      if (!token0Cache.has(m.pool)) {
        token0Cache.set(m.pool, await client.readContract({ address: m.pool, abi: v3Abi, functionName: 'token0' }));
      }
      const baseIsToken0 = token0Cache.get(m.pool)!.toLowerCase() === m.token.toLowerCase();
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
        twap = spot; // pool observe() failed; spot is the only live sample this tick
      }
      return { spot, twap };
    } catch {
      return null;
    }
  };
}

export function mainnetOracleSource(client: PublicClient): PriceSource {
  return async (marketId) => {
    try {
      const [spot, twap, updatedAt] = await client.readContract({
        address: MAINNET_ORACLE_V3,
        abi: MAINNET_ORACLE_ABI,
        functionName: 'getPrices',
        args: [BigInt(marketId)],
      });
      return { spot, twap, updatedAt };
    } catch {
      return null;
    }
  };
}

export function combinedSource(first: PriceSource, second: PriceSource): PriceSource {
  return async (marketId) => (await first(marketId)) ?? second(marketId);
}

export function mainnetClient(rpcUrl: string) {
  return createPublicClient({ transport: http(rpcUrl, { timeout: 12_000 }) });
}
