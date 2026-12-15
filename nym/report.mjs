// Generates the Nym routing report required by the Nym track:
//   1. every outbound flow listed as mixnet or clearnet, with each clearnet exception explained
//   2. the source IP an echo service sees with and without the mixnet
//   3. a check that detects / prevents accidental routing bypass
//   4. latency for 3+ real Dark Book flows with and without the mixnet
//
//   node nym/report.mjs            (RUNS=5 by default; writes nym/report/routing-report.{json,md})
//
// Needs normal internet access (Nym gateways are not reachable from restricted sandboxes).
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

import {
  ClearnetBypassError,
  assertRoutedEgress,
  clearFetch,
  disableMixnet,
  enableMixnet,
  ledger,
  withFlow,
} from './routing.mjs';

const RUNS = Number(process.env.RUNS ?? 5);
const BSC_TESTNET_RPC = process.env.BSC_TESTNET_RPC ?? 'https://bsc-testnet.bnbchain.org';
const BSC_MAINNET_RPC = process.env.BSC_MAINNET_RPC ?? 'https://bsc-dataseed.bnbchain.org';
const ZAMA_RELAYER = process.env.ZAMA_RELAYER ?? 'https://relayer.testnet.zama.org';
const AGENTPERP_ORACLE_V3 = '0xe610f13B9b701EAd414140d047D0C93BFd5e4a8F';
const PROBE_ADDRESS = '0x000000000000000000000000000000000000dEaD';

const rpc = (url, method, params) => ({
  url,
  init: {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  },
});

/** Real Dark Book flows. Each makes the same request an agent or keeper makes in production. */
const FLOWS = [
  {
    name: 'agent-chain-read',
    who: 'agent',
    what: 'BSC testnet JSON-RPC reads before a trade (block number + account nonce)',
    requests: () => [
      rpc(BSC_TESTNET_RPC, 'eth_blockNumber', []),
      rpc(BSC_TESTNET_RPC, 'eth_getTransactionCount', [PROBE_ADDRESS, 'latest']),
    ],
  },
  {
    name: 'zama-relayer-keys',
    who: 'agent',
    what: 'Zama relayer: fetch FHE public key URLs needed to encrypt an order',
    requests: () => [{ url: `${ZAMA_RELAYER}/v2/keyurl`, init: { method: 'GET' } }],
  },
  {
    name: 'keeper-price-mirror',
    who: 'keeper',
    what: "BSC mainnet eth_call to AgentPerp's oracle getPrices(0) (prices mirrored for checks)",
    requests: () => [
      rpc(BSC_MAINNET_RPC, 'eth_call', [{ to: AGENTPERP_ORACLE_V3, data: '0x91492956' + '0'.repeat(64) }, 'latest']),
    ],
  },
  {
    name: 'agent-tx-preflight',
    who: 'agent',
    what: 'BSC testnet eth_estimateGas + gas price (the submit path, without spending funds)',
    requests: () => [
      rpc(BSC_TESTNET_RPC, 'eth_gasPrice', []),
      rpc(BSC_TESTNET_RPC, 'eth_estimateGas', [{ from: PROBE_ADDRESS, to: PROBE_ADDRESS, value: '0x0' }]),
    ],
  },
];

async function timeFlow(flow, f) {
  const t0 = performance.now();
  let ok = true;
  for (const r of flow.requests()) {
    try {
      const res = await f(r.url, r.init);
      await res.arrayBuffer();
      ok &&= res.ok;
    } catch {
      ok = false;
    }
  }
  return { ms: Math.round(performance.now() - t0), ok };
}

const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, median: q(0.5), p90: q(0.9), min: s[0], max: s[s.length - 1] };
};

const report = {
  generatedAt: new Date().toISOString(),
  runs: RUNS,
  node: process.version,
  flows: [],
  echo: null,
  bypass: [],
  setupMs: 0,
  ledger: [],
};

// --- clearnet baseline ---------------------------------------------------------
console.log(`Clearnet baseline (${RUNS} runs per flow)…`);
const clear = {};
for (const flow of FLOWS) {
  clear[flow.name] = [];
  for (let i = 0; i < RUNS; i++) clear[flow.name].push(await timeFlow(flow, clearFetch));
}

// --- mixnet --------------------------------------------------------------------
console.log('Starting Nym tunnel…');
const { setupMs } = await enableMixnet({ strict: true });
report.setupMs = setupMs;
console.log(`Tunnel ready in ${setupMs} ms`);

const echo = await withFlow('echo-check', () => assertRoutedEgress());
// The report is published: the direct (home) IP is never written unless REPORT_FULL_IPS=1.
// The mixnet IP belongs to a public Nym exit, so it is kept.
report.echo = {
  directIp: process.env.REPORT_FULL_IPS === '1' ? echo.directIp : 'redacted (operator home IP)',
  mixnetIp: echo.mixnetIp,
  differ: echo.directIp !== echo.mixnetIp,
};
console.log(`Echo service saw ${report.echo.directIp} directly and ${report.echo.mixnetIp} via Nym`);

for (const flow of FLOWS) {
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await withFlow(flow.name, () => timeFlow(flow, globalThis.fetch)));
  const c = clear[flow.name];
  report.flows.push({
    ...flow,
    requests: undefined,
    clearnet: { ...stats(c.map((r) => r.ms)), okRate: c.filter((r) => r.ok).length / c.length },
    mixnet: { ...stats(runs.map((r) => r.ms)), okRate: runs.filter((r) => r.ok).length / runs.length },
  });
  console.log(
    `${flow.name}: clearnet median ${stats(c.map((r) => r.ms)).median} ms, mixnet median ${stats(runs.map((r) => r.ms)).median} ms`,
  );
}

// --- bypass guard ----------------------------------------------------------------
await withFlow(
  'bypass-canary',
  () =>
    new Promise((resolve) => {
      try {
        https.get('https://api.ipify.org', () => resolve());
        report.bypass.push({ check: 'raw https.get outside fetch', result: 'NOT BLOCKED (bypass possible)' });
        resolve();
      } catch (err) {
        report.bypass.push({
          check: 'raw https.get outside fetch',
          result: err instanceof ClearnetBypassError ? `blocked: ${err.message}` : `error: ${err.message}`,
        });
        resolve();
      }
    }),
);
report.bypass.push({
  check: 'globalThis.fetch replaced by mixnet router',
  result: globalThis.fetch.name === 'routedFetch' ? 'yes: viem, the Zama SDK and price reads all use fetch' : 'NO',
});
report.bypass.push({
  check: 'echo IP differs with mixnet',
  result: report.echo.directIp !== report.echo.mixnetIp ? 'pass' : 'FAIL',
});

report.ledger = ledger();
await disableMixnet().catch(() => {});

// --- write ---------------------------------------------------------------------
const outDir = path.resolve(import.meta.dirname, 'report');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'routing-report.json'), JSON.stringify(report, null, 2) + '\n');

const routeCounts = {};
for (const e of report.ledger)
  routeCounts[`${e.flow}|${e.host}|${e.route}`] = (routeCounts[`${e.flow}|${e.host}|${e.route}`] ?? 0) + 1;
const md = [];
md.push(
  '# Dark Book: Nym routing report',
  '',
  `Generated ${report.generatedAt} on Node ${report.node}. ${RUNS} runs per flow per mode. Tunnel setup took ${setupMs} ms.`,
  '',
);
md.push('## 1. Outbound flows', '', '| Flow | Who | Host | Route | Requests |', '|---|---|---|---|---|');
for (const [k, n] of Object.entries(routeCounts)) {
  const [flow, host, route] = k.split('|');
  const f = FLOWS.find((x) => x.name === flow);
  md.push(`| ${flow} | ${f?.who ?? 'check'} | ${host} | ${route} | ${n} |`);
}
md.push('', '**Clearnet exceptions**', '');
md.push(
  '- Nym bootstrap (nym API / gateway websocket): the entry into the mixnet itself has to be direct. It carries only encrypted Sphinx packets.',
);
md.push('- Transaction signing and FHE encryption are local (no network).');
md.push('- The direct baseline runs in this report are clearnet on purpose, for comparison only.');
md.push(
  '',
  '## 2. Echo-service source IP',
  '',
  '| Mode | IP seen by api.ipify.org |',
  '|---|---|',
  `| Clearnet | ${report.echo.directIp} |`,
  `| Nym mixnet | ${report.echo.mixnetIp} |`,
);
md.push('', '## 3. Bypass detection and prevention', '', '| Check | Result |', '|---|---|');
for (const b of report.bypass) md.push(`| ${b.check} | ${b.result} |`);
md.push(
  '',
  '## 4. Latency (ms)',
  '',
  '| Flow | What | Clearnet median / p90 | Mixnet median / p90 | Mixnet success |',
  '|---|---|---|---|---|',
);
for (const f of report.flows)
  md.push(
    `| ${f.name} | ${f.what} | ${f.clearnet.median} / ${f.clearnet.p90} | ${f.mixnet.median} / ${f.mixnet.p90} | ${Math.round(f.mixnet.okRate * 100)}% |`,
  );
fs.writeFileSync(path.join(outDir, 'routing-report.md'), md.join('\n') + '\n');
console.log(`\nWrote ${path.join('nym', 'report', 'routing-report.md')}`);
process.exit(0);
