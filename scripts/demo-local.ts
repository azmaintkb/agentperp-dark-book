// End-to-end Dark Book demo on the in-process FHEVM node (no network, nothing deployed).
//
//   npx hardhat run scripts/demo-local.ts            (USDT collateral, the default)
//   DARK_COLLATERAL=agc npx hardhat run scripts/demo-local.ts
//
// Three agents open sealed positions, a keeper liquidates and executes TP/SL using 1-bit public
// decryptions, and the LP pool publishes an aggregate NAV. The script prints what the public chain
// shows next to what each position's owner can decrypt, and writes web-preview/demo-snapshot.json.
import fs from 'node:fs';
import path from 'node:path';

import { network } from 'hardhat';
import { getAddress, type Hex } from 'viem';

import {
  COLLATERALS,
  fmtUnits,
  marketParams,
  type CollateralKind,
  DarkBookAgent,
  DarkBookKeeper,
  contractsFor,
  decryptPosition,
  fmtSide,
  publicPosition,
  type Deployment,
} from './lib/darkbook.js';

const conn = await network.getOrCreate();
const { viem, networkHelpers } = conn;
const [deployer, lpWallet, alphaW, betaW, gammaW, gammaOwnerW, keeperW] = await viem.getWalletClients();
const pc = await viem.getPublicClient();

// Prices in the AgentPerp oracle's 1e30 precision (token price in BNB), roughly mainnet-scale.
const prices: Record<number, bigint> = {
  0: 1_250_000_000_000_000_000_000n,
  1: 9_400_000_000_000_000_000_000n,
  2: 3_100_000_000_000_000_000_000n,
};
const move = (m: number, bps: bigint) => (prices[m] = (prices[m] * (10_000n + bps)) / 10_000n);

// --- collateral ------------------------------------------------------------
const kind = (process.env.DARK_COLLATERAL ?? 'usdt').toLowerCase() as CollateralKind;
const preset = COLLATERALS[kind];
// Demo amounts in whole tokens (AGC amounts are 100x the USDT ones, roughly matching value).
const scale = kind === 'usdt' ? 1n : 100n;
const WRAP = 10_000n * scale; // each agent wraps this much
const START = WRAP * preset.unit; // ... which is this many confidential units
const LP_TOKENS = 100_000n * scale;
const units = (whole: bigint) => whole * scale * preset.unit;

// --- deploy ---------------------------------------------------------------
const asset = await viem.deployContract(preset.testToken);
const registry = await viem.deployContract('TestAgentRegistry');
const oracle = await viem.deployContract('MirrorPriceOracle', [deployer.account.address]);
const cToken = await viem.deployContract(preset.wrapper, [asset.address]);
const vault = await viem.deployContract('DarkPerpVault', [
  cToken.address,
  registry.address,
  oracle.address,
  deployer.account.address,
  deployer.account.address,
  // AGC: the 50% burn share is burned. USDT: it goes to the LP pool (95% of fees to LPs).
  kind === 'agc' ? '0x000000000000000000000000000000000000dEaD' : '0x0000000000000000000000000000000000000000',
]);
await oracle.write.setReporter([keeperW.account.address, true]);
const d: Deployment = {
  network: 'in-process',
  chainId: await pc.getChainId(),
  deployedAt: new Date().toISOString(),
  owner: deployer.account.address,
  collateral: kind,
  contracts: {
    asset: asset.address,
    registry: registry.address,
    oracle: oracle.address,
    cToken: cToken.address,
    vault: vault.address,
  },
  markets: preset.markets.map((m, i) => ({ id: i, symbol: m.symbol, oracleMarketId: m.oracleMarketId })),
};
for (const m of marketParams(kind))
  await vault.write.addMarket([m.symbol, m.oracleMarketId, m.maxSize, m.maxOiPerSide, m.minCollateral]);

const events: string[] = [];
const log = (l: string) => {
  console.log(l);
  events.push(l.trim());
};
const keeper = await DarkBookKeeper.create(
  conn,
  d,
  keeperW,
  async (m) => ({ spot: prices[m], twap: prices[m] }),
  log,
  0,
);
await keeper.mirrorPrices();

// --- LP seeds the pool ---------------------------------------------------------
const lp = await contractsFor(conn, d, lpWallet);
await lp.registry.write.register(['lp-agent']);
await lp.asset.write.faucet();
await lp.asset.write.approve([vault.address, LP_TOKENS * 10n ** 18n]);
await lp.vault.write.requestDepositLP([LP_TOKENS * 10n ** 18n], { value: await vault.read.execFeeBnb() });
await keeper.publishNav(); // first epoch NAV settles the queued deposit
await lp.vault.write.claimLp([1n, lpWallet.account.address]);
log(
  `LP agent deposited ${fmtUnits(LP_TOKENS * preset.unit, d)} into the Dark Book pool (queued, settled at the epoch NAV)`,
);

// --- three agents open sealed positions ------------------------------------------
const alpha = await DarkBookAgent.create(conn, d, alphaW);
const beta = await DarkBookAgent.create(conn, d, betaW);
const gamma = await DarkBookAgent.create(conn, d, gammaW);
await alpha.onboard('alpha-momentum', WRAP);
await beta.onboard('beta-meanrevert', WRAP);
await gamma.onboard('gamma-swing', WRAP);

const a1 = await alpha.open({ marketId: 0, isLong: true, collateral: units(2_000n), leverage: 5 });
const b1 = await beta.open({ marketId: 1, isLong: false, collateral: units(5_000n), leverage: 3 });
const g1 = await gamma.open({ marketId: 2, isLong: true, collateral: units(3_000n), leverage: 2 });
await gamma.setTpSl(g1, 8, 4);
await gamma.grantViewer(g1, gammaOwnerW.account.address);
log(
  'alpha, beta and gamma opened sealed positions; gamma set an encrypted TP 8% / SL 4% and shared view access with its owner',
);

const marketName = (id: number) => preset.markets[id].symbol;
const short = (h: unknown) => `${String(h).slice(0, 10)}…`;

async function printBook(title: string) {
  console.log(`\n=== ${title} ===`);
  console.log('PUBLIC CHAIN VIEW (anyone):');
  for (const id of [a1, b1, g1]) {
    const p = await publicPosition(conn, d, id);
    console.log(
      `  #${id} ${marketName(p.marketId).padEnd(10)} ${p.trader.slice(0, 8)}  open=${p.isOpen}  side=🔒 ${short(p.sealed.isLong)}  size=🔒 ${short(p.sealed.size)}  margin=🔒 ${short(p.sealed.collateral)}`,
    );
  }
  console.log("OWNER VIEW (each agent decrypts only its own; gamma's human owner was granted access):");
  for (const [id, who, label] of [
    [a1, alpha.address, 'alpha'],
    [b1, beta.address, 'beta'],
    [g1, gammaOwnerW.account.address, 'gamma owner'],
  ] as const) {
    const p = await decryptPosition(conn, d, id, who);
    console.log(
      `  #${id} ${label.padEnd(11)} ${fmtSide(p.isLong)} size=${fmtUnits(p.size, d)}  margin=${fmtUnits(p.collateral, d)}  maxProfit=${fmtUnits(p.maxProfit, d)}`,
    );
  }
  try {
    await decryptPosition(conn, d, a1, beta.address);
    console.log('  !! beta could read alpha (unexpected)');
  } catch {
    console.log("  beta trying to read alpha's position -> denied by the FHE ACL");
  }
}

await printBook('After opening');

async function captureBook() {
  return Promise.all(
    [a1, b1, g1].map(async (id, i) => {
      const p = await publicPosition(conn, d, id);
      const owner = [alpha.address, beta.address, gammaOwnerW.account.address][i];
      const priv = await decryptPosition(conn, d, id, owner);
      return {
        id: Number(id),
        market: marketName(p.marketId),
        trader: p.trader,
        agent: ['alpha-momentum', 'beta-meanrevert', 'gamma-swing'][i],
        openedAt: p.openedAt,
        isOpen: p.isOpen,
        hasTrigger: p.hasTrigger,
        entryPrice: p.entryPrice.toString(),
        handles: { isLong: p.sealed.isLong as Hex, size: p.sealed.size as Hex, collateral: p.sealed.collateral as Hex },
        // Only shown in the preview's "owner view" mode, which simulates a wallet with ACL access.
        ownerView: {
          viewer: getAddress(owner),
          isLong: priv.isLong,
          size: priv.size.toString(),
          collateral: priv.collateral.toString(),
          maxProfit: priv.maxProfit.toString(),
        },
      };
    }),
  );
}
const openBook = await captureBook();
const openPrices = Object.fromEntries(Object.entries(prices).map(([k, v]) => [k, v.toString()]));

// --- market moves; keeper runs ---------------------------------------------------------
await networkHelpers.time.increase(120);
move(0, -1_900n); // AGCBNB -19% -> alpha (5x long) under maintenance margin
move(1, -500n); // AIBNB -5% -> beta (short) in profit
move(2, 900n); // STARSAIBNB +9% -> gamma TP (8%) hit
log('Prices moved: AGCBNB -19%, AIBNB -5%, STARSAIBNB +9%');
console.log('\nKeeper pass (each check reveals exactly one bit):');
const result = await keeper.runOnce();

// --- beta takes profit manually ---------------------------------------------------------
await beta.close(b1);
log('beta closed its position manually');

await networkHelpers.time.increase(86_400); // next epochs: NAV once per hour, fee flushes at most once a day
await keeper.publishNav();
await vault.write.flushFees();
log(
  kind === 'usdt'
    ? 'Fees flushed: 95% to the LP pool, 5% to the fee recipient (amounts stay encrypted)'
    : 'Fees flushed: 50% burned, 45% dripped to the LP pool, 5% to the fee recipient (amounts stay encrypted)',
);

console.log(`\n=== Final c${preset.symbol} balances (decrypted by each owner) ===`);
const balances = {
  alpha: await alpha.balance(),
  beta: await beta.balance(),
  gamma: await gamma.balance(),
};
for (const [k, v] of Object.entries(balances))
  console.log(`  ${k.padEnd(6)} ${fmtUnits(v, d)} (started with ${fmtUnits(START, d)})`);
console.log(`  keeper liquidated ${result.liquidated}, executed ${result.triggered} TP/SL`);
console.log(`  public epoch NAV: ${fmtUnits(await vault.read.lastNav(), d)} (the only pool figure anyone can see)`);

// --- snapshot for the local web preview -----------------------------------------------
const snapshot = {
  generatedAt: new Date().toISOString(),
  note: 'Local in-process demo run. Not a live deployment.',
  collateral: { kind, symbol: preset.symbol, unit: preset.unit.toString() },
  markets: d.markets.map((m) => ({ ...m, price: prices[m.oracleMarketId].toString() })),
  nav: {
    nav: (await vault.read.lastNav()).toString(),
    epoch: Number(await vault.read.lastNavEpoch()),
    at: Number(await vault.read.lastNavAt()),
  },
  openPrices,
  positions: openBook,
  outcomes: {
    [Number(a1)]: { status: 'liquidated', by: 'keeper', reveal: '1 bit: liquidatable = true' },
    [Number(b1)]: { status: 'closed by agent', pnl: (balances.beta - START).toString() },
    [Number(g1)]: {
      status: 'take-profit hit',
      by: 'keeper',
      reveal: '1 bit: TP/SL hit = true (which one stays private)',
      pnl: (balances.gamma - START).toString(),
    },
  },
  events,
};
const out = path.resolve(import.meta.dirname, '..', 'web-preview', 'demo-snapshot.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(snapshot, null, 2) + '\n');
console.log(`\nSnapshot written to ${path.relative(process.cwd(), out)}`);
