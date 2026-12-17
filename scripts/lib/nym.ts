// Run a Dark Book agent or keeper with all of its network traffic on the Nym mixnet (NYM_ROUTE=1).
//
// - fetch-based traffic (the Zama relayer SDK, the Sepolia key check, the mainnet price reads through viem) goes
//   through mixFetch via nym/routing.mjs, in strict mode (Node http/https requests to other hosts throw).
// - Hardhat's own JSON-RPC client does not use fetch, so it is pointed at a local bridge on 127.0.0.1 that
//   forwards each JSON-RPC call through mixFetch to the real BSC RPC. Nothing leaves the machine except through
//   the mixnet or to Nym's own gateways.
// - On exit, the flow ledger (hosts, routes, timings; never IP addresses) is written to
//   nym/report/e2e-<label>-<time>.json for the routing report.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const NYM_DIR = path.resolve(import.meta.dirname, '..', '..', 'nym');

/** Must run before `network.getOrCreate()`: it rewrites BSC_TESTNET_RPC_URL to the local bridge. */
export async function routeThroughNym(label: string) {
  const routingPath = path.join(NYM_DIR, 'routing.mjs');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r: any = await import(routingPath);
  const t0 = Date.now();
  await r.enableMixnet({ strict: true });
  const setupMs = Date.now() - t0;
  // Egress check: an echo service must see a different IP through the mixnet. Only the yes/no is kept.
  await r.withFlow('echo-check', () => r.assertRoutedEgress());

  const upstream = process.env.BSC_TESTNET_RPC_URL;
  if (!upstream) throw new Error('NYM_ROUTE=1 needs BSC_TESTNET_RPC_URL set in the environment');
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      r.withFlow('chain-rpc', () =>
        globalThis.fetch(upstream, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      )
        .then(async (up: Response) => {
          res.writeHead(up.status, { 'content-type': 'application/json' });
          res.end(await up.text());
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

  process.on('exit', () => {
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
  });
  console.log(`Nym: mixnet tunnel up in ${setupMs} ms; egress IP differs from direct; RPC bridged via mixFetch`);
}
