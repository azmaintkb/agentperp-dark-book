// 24H sparkline points for each market, used by the worker's GET /api/chart.
//
// GeckoTerminal's free API is rate-limited per caller, and a Cloudflare worker shares its outgoing addresses, so asking
// it for every market fails often. Coins listed on Binance therefore come from Binance's public market-data host first.
// Good answers are cached, and the last good one is served when every source is down.

export type ChartPoint = [time: number, price: number];
export type Chart = { ok: boolean; src?: string; asOf?: number; stale?: boolean; pts: ChartPoint[] };
export type ChartMarket = { kind: string; pool: string; binance?: string };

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
  const lastGoodKey = `last-good/${marketId}`;
  for (const source of chartSources(market)) {
    try {
      const res = await deps.fetch(source.url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) continue;
      const pts = source.read(await res.json(), deps.now() / 1000);
      if (pts.length < 2) continue;
      const chart: Chart = { ok: true, src: source.name, asOf: deps.now(), pts };
      await deps.store.put(lastGoodKey, chart, LAST_GOOD_SEC).catch(() => undefined);
      return { chart, maxAge: FRESH_SEC };
    } catch {
      // timed out, unreachable or not JSON: try the next source
    }
  }
  const lastGood = await deps.store.get(lastGoodKey).catch(() => undefined);
  if (lastGood) return { chart: { ...lastGood, stale: true }, maxAge: RETRY_SEC };
  return { chart: { ok: false, pts: [] }, maxAge: RETRY_SEC };
}
