// 24H sparkline points for each market, used by the worker's GET /api/chart and by the page.
//
// GeckoTerminal's free API is rate-limited per caller, and a Cloudflare worker shares its outgoing addresses, so asking
// it for every market fails often. Coins listed on Binance therefore come from Binance's public market-data host first.
// Good answers are cached, and the last good one is served when every source is down. When the worker has no fresh chart,
// the page runs the same code to ask the sources from the visitor's browser.

export type ChartPoint = [time: number, price: number];
export type Chart = { ok: boolean; src?: string; asOf?: number; stale?: boolean; pts: ChartPoint[]; errors?: string[] };
export type ChartMarket = { kind: string; category: string; pool: string; binance?: string };

export const MARKET_POOLS: Record<number, ChartMarket> = {
  0: { kind: 'agentperp', category: 'meme', pool: '0xe56041cddbb46db01c67b7a62684f428a04db8c6' }, // AGCBNB
  1: { kind: 'agentperp', category: 'meme', pool: '0x6c3d8b927b8c38d5907ae64b17804871c97cef97' }, // AIBNB
  2: { kind: 'agentperp', category: 'meme', pool: '0x38fbdd5ce58a73de08e670ad114b2a78c4298956' }, // STARSAIBNB
  3: { kind: 'gecko', category: 'stock', pool: '0x8fb4243b553ac29ba088acf00b9b7da24bd6690c' }, // NVDAB
  4: { kind: 'gecko', category: 'stock', pool: '0xb0f5e5400e8f0f7c242f2b7740c004f020579c41' }, // TSLAB
  5: { kind: 'gecko', category: 'major', pool: '0x46cf1cf8c69595804ba91dfdd8d6b960c9b0a7c4', binance: 'BTCUSDT' }, // BTC
  6: { kind: 'gecko', category: 'major', pool: '0x36696169c63e42cd08ce11f5deebbcebae652050', binance: 'BNBUSDT' }, // BNB
  7: { kind: 'gecko', category: 'major', pool: '0xbe141893e4c6ad9272e8c04bab7e6a10604501a5', binance: 'ETHUSDT' }, // ETH
  8: { kind: 'gecko', category: 'major', pool: '0x7f51c8aaa6b0599abd16674e2b17fec7a9f674a1', binance: 'CAKEUSDT' }, // CAKE
  9: { kind: 'gecko', category: 'major', pool: '0x71f5a8f7d448e59b1ede00a19fe59e05d125e742', binance: 'XRPUSDT' }, // XRP
};

export type ChartDeps = {
  fetch: (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;
  /** Stored answers, by key. `ttl` is in seconds. */
  store: { get(key: string): Promise<Chart | undefined>; put(key: string, value: Chart, ttl: number): Promise<void> };
  now: () => number;
};

export const FRESH_SEC = 300;
export const LAST_GOOD_SEC = 6 * 3600;
export const RETRY_SEC = 30;
const TIMEOUT_MS = 5_000;
const BINANCE_MAX_AGE_SEC = 2 * 3600;

function toPoints(rows: unknown, timeUnit: number, priceColumn: number): ChartPoint[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row: unknown[]): ChartPoint => [Number(row[0]) / timeUnit, Number(row[priceColumn])])
    .filter(([time, price]) => Number.isFinite(time) && Number.isFinite(price) && price > 0)
    .sort((a, b) => a[0] - b[0]);
}

type Source = { name: string; url: string; read: (body: any, nowSec: number) => ChartPoint[] };

export function chartSources(market: ChartMarket): Source[] {
  if (market.kind === 'agentperp') {
    return [
      {
        name: 'agentperp',
        url: `https://agentperpdex.xyz/api/chart?pool=${market.pool}&tf=24h&cur=token`,
        read: (body) => (Array.isArray(body?.pts) ? body.pts : []),
      },
    ];
  }
  const sources: Source[] = [];
  if (market.binance) {
    sources.push({
      name: 'binance',
      url: `https://data-api.binance.vision/api/v3/klines?symbol=${market.binance}&interval=15m&limit=96`,
      read: (body, nowSec) => {
        const pts = toPoints(body, 1000, 4);
        // A delisted or halted pair still answers, with old candles.
        const last = pts.at(-1);
        return last && nowSec - last[0] <= BINANCE_MAX_AGE_SEC ? pts : [];
      },
    });
  }
  sources.push({
    name: 'gecko',
    url: `https://api.geckoterminal.com/api/v2/networks/bsc/pools/${market.pool}/ohlcv/minute?aggregate=15&limit=96&currency=usd`,
    read: (body) => toPoints(body?.data?.attributes?.ohlcv_list, 1, 4),
  });
  return sources;
}

/** Returns the chart and how many seconds browsers and the edge may reuse it. */
export async function loadChart(
  marketId: number,
  market: ChartMarket,
  deps: ChartDeps,
): Promise<{ chart: Chart; maxAge: number }> {
  const errors: string[] = []; // why each source failed, returned so that a failure on the server can be diagnosed
  const lastGoodKey = `last-good/${marketId}`;
  for (const source of chartSources(market)) {
    try {
      const res = await deps.fetch(source.url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        errors.push(`${source.name}: HTTP ${res.status}`);
        continue;
      }
      const pts = source.read(await res.json(), deps.now() / 1000);
      if (pts.length < 2) {
        errors.push(`${source.name}: no usable points`);
        continue;
      }
      const chart: Chart = { ok: true, src: source.name, asOf: deps.now(), pts };
      await deps.store.put(lastGoodKey, chart, LAST_GOOD_SEC).catch(() => undefined);
      return { chart, maxAge: FRESH_SEC };
    } catch (err) {
      // timed out, unreachable or not JSON: try the next source
      errors.push(`${source.name}: ${(err as Error).name}`);
    }
  }
  const lastGood = await deps.store.get(lastGoodKey).catch(() => undefined);
  if (lastGood) return { chart: { ...lastGood, stale: true, errors }, maxAge: RETRY_SEC };
  return { chart: { ok: false, pts: [], errors }, maxAge: RETRY_SEC };
}
