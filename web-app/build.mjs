import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const appDir = import.meta.dirname;
const repoRoot = path.resolve(appDir, '..');
const outDir = path.join(appDir, '.cloudflare', 'output', 'v0');
const workerDir = path.join(outDir, 'workers', 'default');
const bundleDir = path.join(workerDir, 'bundle');
const assetsDir = path.join(workerDir, 'assets');
const wasmOutDir = path.join(assetsDir, 'wasm');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(bundleDir, { recursive: true });
fs.mkdirSync(wasmOutDir, { recursive: true });

// 1. Bundle Cloudflare Edge Worker
await esbuild.build({
  entryPoints: [path.join(appDir, 'worker.mjs')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  mainFields: ['browser', 'module', 'main'],
  conditions: ['workerd', 'worker', 'browser', 'module', 'default'],
  minify: true,
  outfile: path.join(bundleDir, 'index.mjs'),
  nodePaths: [path.join(repoRoot, 'node_modules')],
});

// 2. Bundle Browser App (@fhevm/sdk/viem + viem)
// Stub *.wasm.base64.js so the JS stays tiny and loads raw binary .wasm files from /wasm/ via locateFile.
const browserShimsPlugin = {
  name: 'fhevm-browser-shims',
  setup(build) {
    build.onResolve({ filter: /\.wasm\.base64\.js$/ }, (args) => ({
      path: args.path,
      namespace: 'stub-base64',
    }));
    build.onLoad({ filter: /.*/, namespace: 'stub-base64' }, () => ({
      contents: 'export default ""; export const wasmBase64 = "";',
      loader: 'js',
    }));
    build.onResolve({ filter: /^(node:)?(fs|fs\/promises|path|url|worker_threads|module)$/ }, (args) => ({
      path: args.path,
      namespace: 'stub-node',
    }));
    build.onLoad({ filter: /.*/, namespace: 'stub-node' }, () => ({
      contents:
        'export const readFile = async () => { throw new Error("node fs unavailable in browser"); }; export const access = readFile; export const fileURLToPath = (u) => String(u); export const pathToFileURL = (p) => new URL("file://" + p); export const createRequire = () => () => ({}); export const Worker = globalThis.Worker; export default {};',
      loader: 'js',
    }));
  },
};

const clientRes = await esbuild.build({
  entryPoints: [path.join(appDir, 'src', 'app.ts')],
  bundle: true,
  format: 'esm',
  splitting: true,
  platform: 'browser',
  target: 'es2022',
  mainFields: ['browser', 'module', 'main'],
  conditions: ['browser', 'module', 'default'],
  minify: true,
  metafile: true,
  outdir: assetsDir,
  entryNames: '[name]',
  chunkNames: 'chunks/[name]-[hash]',
  nodePaths: [path.join(repoRoot, 'node_modules')],
  plugins: [browserShimsPlugin],
});

// 3. Copy raw binary WASM assets from @fhevm/sdk/wasm/ -> assets/wasm/
const sdkWasmRoot = path.join(repoRoot, 'node_modules', '@fhevm', 'sdk', 'wasm');
const wasmMap = [
  ['tfhe/v1.5.3/tfhe_bg.wasm', 'tfhe_bg.v1.5.3.wasm'],
  ['tfhe/v1.6.2/tfhe_bg.wasm', 'tfhe_bg.v1.6.2.wasm'],
  ['tkms/v0.13.10/kms_lib_bg.wasm', 'kms_lib_bg.v0.13.10.wasm'],
  ['tkms/v0.13.20-0/kms_lib_bg.wasm', 'kms_lib_bg.v0.13.20-0.wasm'],
  ['tkms/v0.14.3/kms_lib_bg.wasm', 'kms_lib_bg.v0.14.3.wasm'],
];
for (const [srcRel, dstName] of wasmMap) {
  const src = path.join(sdkWasmRoot, srcRel);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(wasmOutDir, dstName));
  }
}

// 4. Copy static public files + AP logo
const pubDir = path.join(appDir, 'public');
for (const name of fs.readdirSync(pubDir)) {
  fs.copyFileSync(path.join(pubDir, name), path.join(assetsDir, name));
}
const logoSrc = path.resolve(repoRoot, '..', 'web', 'logo.png');
if (fs.existsSync(logoSrc)) {
  fs.copyFileSync(logoSrc, path.join(assetsDir, 'logo.png'));
}

// 5. Write Cloudflare Build Output v0 manifests
fs.writeFileSync(
  path.join(outDir, 'config.json'),
  JSON.stringify({ buildContext: { isPreview: false } }, null, 2),
);

fs.writeFileSync(
  path.join(workerDir, 'worker.config.json'),
  JSON.stringify(
    {
      name: 'darkbook',
      compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat'],
      workersDev: true,
      domains: ['dark.agentperpdex.xyz'],
      env: {
        PAIR_KV: {
          type: 'kv',
          id: process.env.DARKBOOK_KV_ID || 'e8c822967258458b824d09819efa645a',
        },
      },
      assets: {
        runWorkerFirst: ['/api/*'],
      },
      manifest: {
        type: 'complete',
        mainModule: 'index.mjs',
        modules: {
          'index.mjs': { type: 'esm' },
        },
      },
    },
    null,
    2,
  ),
);

const appBytes = fs.statSync(path.join(assetsDir, 'app.js')).size;
const workerBytes = fs.statSync(path.join(bundleDir, 'index.mjs')).size;
console.log(
  `Built darkbook: worker ${(workerBytes / 1024).toFixed(1)} KiB, app.js ${(appBytes / 1024).toFixed(1)} KiB, chunks: ${Object.keys(clientRes.metafile.outputs).length}`,
);
