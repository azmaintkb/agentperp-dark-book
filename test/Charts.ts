// The site's price charts must survive a rate-limited or unreachable data source.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type Chart, FRESH_SEC, LAST_GOOD_SEC, loadChart, RETRY_SEC } from '../web-app/charts.js';

const NOW = 1_800_000_000_000;
const BTC = { kind: 'gecko', category: 'major', pool: '0xbtc', binance: 'BTCUSDT' };
const NVDAB = { kind: 'gecko', category: 'stock', pool: '0xnvda' };
const klines = (endSec: number) => [
  [(endSec - 900) * 1000, '1', '1', '1', '100.5'],
  [endSec * 1000, '1', '1', '1', '101.5'],
];
const gecko = {
  data: {
    attributes: {
      ohlcv_list: [
        [1800, 1, 1, 1, 51],
        [900, 1, 1, 1, 50],
      ],
    },
  },
};

/** `answers` maps part of a URL to a JSON body, or to an HTTP error status. Anything else is unreachable. */
function setup(answers: Record<string, unknown>) {
  const asked: string[] = [];
  const saved = new Map<string, { value: Chart; ttl: number }>();
  const deps = {
    now: () => NOW,
    fetch: (url: string) => {
      asked.push(new URL(url).host);
      const body = Object.entries(answers).find(([part]) => url.includes(part))?.[1];
      if (body === undefined) return Promise.reject(new Error('unreachable'));
      return Promise.resolve(
        typeof body === 'number' ? new Response('', { status: body }) : new Response(JSON.stringify(body)),
      );
    },
    store: {
      get: (key: string) => Promise.resolve(saved.get(key)?.value),
      put: (key: string, value: Chart, ttl: number) => {
        saved.set(key, { value, ttl });
        return Promise.resolve();
      },
    },
  };
  return { answers, asked, saved, deps };
}

void describe('Site charts', function () {
  void it('reads listed coins from Binance and does not touch GeckoTerminal', async function () {
    const s = setup({ 'symbol=BTCUSDT': klines(NOW / 1000), geckoterminal: gecko });
    const { chart, maxAge } = await loadChart(5, BTC, s.deps);
    assert.equal(chart.src, 'binance');
    assert.deepEqual(chart.pts, [
      [NOW / 1000 - 900, 100.5],
      [NOW / 1000, 101.5],
    ]);
    assert.equal(maxAge, FRESH_SEC);
    assert.deepEqual(s.asked, ['data-api.binance.vision']);
    assert.equal(s.saved.get('last-good/5')?.ttl, LAST_GOOD_SEC);
  });

  void it('falls back to GeckoTerminal when Binance refuses, is unreachable or has only old candles', async function () {
    for (const binance of [451, undefined, klines(NOW / 1000 - 86_400), { code: -1121 }]) {
      const s = setup({ ...(binance === undefined ? {} : { binance }), geckoterminal: gecko });
      const { chart } = await loadChart(5, BTC, s.deps);
      assert.equal(chart.src, 'gecko');
      assert.deepEqual(chart.pts, [
        [900, 50],
        [1800, 51],
      ]);
    }
  });

  void it('serves the last good chart, marked stale, while the source is rate-limited', async function () {
    const s = setup({ geckoterminal: gecko });
    await loadChart(3, NVDAB, s.deps);
    s.answers.geckoterminal = 429;
    const { chart, maxAge } = await loadChart(3, NVDAB, s.deps);
    assert.equal(chart.stale, true);
    assert.equal(chart.asOf, NOW);
    assert.equal(chart.pts.length, 2);
    assert.equal(maxAge, RETRY_SEC);
  });

  void it('says so when there is nothing to show, and still answers if the store fails', async function () {
    const s = setup({ geckoterminal: 429 });
    assert.deepEqual((await loadChart(3, NVDAB, s.deps)).chart, {
      ok: false,
      pts: [],
      errors: ['gecko: HTTP 429'],
    });
    s.answers.geckoterminal = gecko;
    s.deps.store.put = () => Promise.reject(new Error('full'));
    assert.equal((await loadChart(3, NVDAB, s.deps)).chart.ok, true);
  });
});
