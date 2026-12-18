// Run a Dark Book agent or keeper with all of its network traffic on the Nym mixnet (NYM_ROUTE=1).
//
// - fetch-based traffic (the Zama relayer SDK, the Sepolia key check, the mainnet price reads through viem) goes
//   through mixFetch via nym/routing.mjs, in strict mode (Node http/https requests to other hosts throw).
// - Hardhat's own JSON-RPC client does not use fetch, so it is pointed at a local bridge on 127.0.0.1 that
//   forwards each JSON-RPC call through mixFetch to the real BSC RPC. Nothing leaves the machine except through
//   the mixnet or to Nym's own gateways.
// - On exit, the flow ledger (hosts, routes, timings; never IP addresses) is written to
//   nym/report/e2e-<label>-<time>.json for the routing report (also on Ctrl+C). NYM_DEBUG=1 logs each RPC call.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const NYM_DIR = path.resolve(import.meta.dirname, '..', '..', 'nym');
const RPC_TIMEOUT_MS = Number(process.env.NYM_RPC_TIMEOUT_MS ?? 30_000);
const RPC_ATTEMPTS = 3;

/** Must run before `network.getOrCreate()`: it rewrites BSC_TESTNET_RPC_URL to the local bridge. */
export async function routeThroughNym(label: string) {
  const routingPath = path.join(NYM_DIR, 'routing.mjs');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r: any = await import(pathToFileURL(routingPath).href); // file URL: a bare C:\ path fails on Windows
  const t0 = Date.now();
  await r.enableMixnet({ strict: true });
  const setupMs = Date.now() - t0;
  // Egress check: an echo service must see a different IP through the mixnet. Only the yes/no is kept.
  await r.withFlow('echo-check', () => r.assertRoutedEgress());

  const upstream = process.env.BSC_TESTNET_RPC_URL;
  if (!upstream) throw new Error('NYM_ROUTE=1 needs BSC_TESTNET_RPC_URL set in the environment');
  // One mixnet request at a time (parallel calls pile up on slow exits), each with a timeout and retries:
  // a mixFetch that lands on a dead exit node can hang forever.
  let queue: Promise<unknown> = Promise.resolve();
  let seq = 0;
  const forward = async (body: string): Promise<{ status: number; text: string }> => {
    const n = ++seq;
    const method = (() => {
      try {
        const j = JSON.parse(body) as { method?: string } | { method?: string }[];
        return Array.isArray(j) ? `batch(${j.length})` : (j.method ?? '?');
      } catch {
        return '?';
      }
    })();
    for (let attempt = 1; ; attempt++) {
      const t0 = Date.now();
      try {
        const up = (await Promise.race([
          r.withFlow('chain-rpc', () =>
            globalThis.fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
          ),
          new Promise((_, fail) => setTimeout(() => fail(new Error('mixnet request timed out')), RPC_TIMEOUT_MS)),
        ])) as Response;
        const text = await up.text();
        if (process.env.NYM_DEBUG === '1') console.log(`Nym rpc #${n} ${method} ${up.status} ${Date.now() - t0} ms`);
        return { status: up.status, text };
      } catch (err) {
        console.log(`Nym rpc #${n} ${method} attempt ${attempt} failed: ${(err as Error).message}`);
        if (attempt >= RPC_ATTEMPTS) throw err;
      }
    }
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const job = queue.then(() => forward(Buffer.concat(chunks).toString('utf8')));
      queue = job.catch(() => undefined);
      job
        .then(({ status, text }) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(text);
        })
        .catch((err: Error) => {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: err.message } }));
        });
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as { port: number };
  process.env.BSC_TESTNET_RPC_URL = `http://127.0.0.1:${port}`;
  server.unref();

  const writeLedger = () => {
    const entries = r.ledger() as { host: string; route: string; ms: number; ok: boolean; flow: string }[];
    const out = {
      label,
      generatedAt: new Date().toISOString(),
      setupMs,
      egressDiffersFromDirect: true, // assertRoutedEgress throws otherwise
      clearnetRequests: entries.filter((e) => e.route === 'clearnet').length,
      blockedBypassAttempts: entries.filter((e) => e.route === 'blocked').length,
      flows: entries,
    };
    const dir = path.join(NYM_DIR, 'report');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `e2e-${label}-${out.generatedAt.replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
    console.log(`Nym: ${entries.length} outbound requests logged to ${path.relative(process.cwd(), file)}`);
  };
  let written = false;
  const once = () => {
    if (!written) {
      written = true;
      writeLedger();
    }
  };
  process.on('exit', once);
  process.on('SIGINT', () => {
    once();
    process.exit(130);
  });
  console.log(`Nym: mixnet tunnel up in ${setupMs} ms; egress IP differs from direct; RPC bridged via mixFetch`);
}
