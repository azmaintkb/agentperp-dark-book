// The keeper must stay cheap (no pointless pushes or checks) without ever missing a liquidation or a TP/SL.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { network } from 'hardhat';

import { contractsFor, DarkBookAgent, DarkBookKeeper, type Deployment } from '../scripts/lib/darkbook.js';
import { CheckPlanner, DEFAULT_RULES, LIQ_MIN_STRESS_PPM, pricePushDue } from '../scripts/lib/keeper-rules.js';

const ENTRY = 10n ** 30n;
const at = (ppm: bigint) => (ENTRY * (1_000_000n + ppm)) / 1_000_000n;
const feed = (ppm: bigint) => ({ spot: at(ppm), twap: at(ppm), updatedAt: 0n });

void describe('Keeper cost rules', function () {
  void it('pushes a price when it gets old or moves, not on every pass', function () {
    const onchain = { spot: ENTRY, twap: ENTRY, updatedAt: 1_000n };
    const live = (ppm: bigint) => ({ spot: at(ppm), twap: at(0n) });
    assert.equal(pricePushDue(onchain, live(0n), 1_599n, DEFAULT_RULES), false);
    assert.equal(pricePushDue(onchain, live(0n), 1_600n, DEFAULT_RULES), true);
    assert.equal(pricePushDue(onchain, live(4_900n), 1_001n, DEFAULT_RULES), false);
    assert.equal(pricePushDue(onchain, live(-5_000n), 1_001n, DEFAULT_RULES), true);
    assert.equal(pricePushDue({ spot: 0n, twap: 0n, updatedAt: 0n }, live(0n), 1n, DEFAULT_RULES), true);
    // A source with its own clock that has not updated: re-pushing the same stale price changes nothing.
    assert.equal(pricePushDue(onchain, live(9_000n), 9_999n, DEFAULT_RULES, 1_000n), false);
    assert.equal(pricePushDue(onchain, live(0n), 9_999n, DEFAULT_RULES, 2_000n), true);
  });

  void it('repeats a liquidation check only when things got worse than the last "no"', function () {
    const p = new CheckPlanner();
    const due = (ppm: bigint, now = 0n) => p.liquidationDue(1n, ENTRY, 0n, at(ppm), now);
    assert.equal(due(-117_000n), false);
    assert.equal(due(-119_000n), true);
    p.liquidationCleared(1n, ENTRY, 0n, at(-119_000n), 0n);
    assert.equal(due(-120_000n), false);
    assert.equal(due(-122_000n), true);
    assert.equal(due(119_000n), true); // the other direction was never checked
    assert.equal(due(-119_000n, 3n * 86_400n), true); // 3 days of borrow fee
    // Borrow fees alone can reach the limit after ~118 days: hourly checks at any price.
    const old = 119n * 86_400n;
    assert.equal(due(0n, old), true);
    p.liquidationCleared(1n, ENTRY, 0n, at(0n), old);
    assert.equal(due(0n, old + 3_599n), false);
    assert.equal(due(0n, old + 3_600n), true);
  });

  void it('repeats a TP/SL check only when the price goes further, and forgets when levels change', function () {
    const p = new CheckPlanner();
    const due = (ppm: bigint, now: bigint, levels = 'a') => p.triggerDue(1n, ENTRY, 0n, levels, feed(ppm), now);
    assert.equal(due(50_000n, 59n), false); // minimum hold
    assert.equal(due(50_000n, 60n), true);
    p.triggerCleared(1n, ENTRY, 'a', at(50_000n), 60n);
    assert.equal(due(49_000n, 9_999n), false);
    assert.equal(due(50_500n, 61n), false);
    assert.equal(due(50_500n, 60n + 1_800n), true); // small step, but waited long enough
    assert.equal(due(51_000n, 61n), true);
    assert.equal(due(-2_000n, 61n), true); // other direction
    assert.equal(due(49_000n, 61n, 'b'), true); // new levels
    const wide = { spot: at(90_000n), twap: at(50_000n), updatedAt: 0n };
    assert.equal(new CheckPlanner().triggerDue(1n, ENTRY, 0n, 'a', wide, 60n), false); // vault waits above 3% spread
  });
});

void describe('Keeper on the vault', async function () {
  const conn = await network.create();
  const { viem, networkHelpers } = conn;
  const [owner, lp, alice, bob, keeperW] = await viem.getWalletClients();
  const pc = await viem.getPublicClient();
  const U = 1_000_000n;
  let d: Deployment, vault: any, oracle: any, keeper: DarkBookKeeper;
  let px: { spot: bigint; twap: bigint };

  beforeEach(async function () {
    const asset = await viem.deployContract('TestUSDT');
    const registry = await viem.deployContract('TestAgentRegistry');
    oracle = await viem.deployContract('MirrorPriceOracle', [owner.account.address]);
    const cToken = await viem.deployContract('ConfidentialUSDT', [asset.address]);
    const me = owner.account.address;
    vault = await viem.deployContract('DarkPerpVault', [cToken.address, registry.address, oracle.address, me, me]);
    await vault.write.addMarket(['BTC', 20, 15_000n * U, 75_000n * U, 10n * U]);
    await oracle.write.setReporter([keeperW.account.address, true]);
    d = {
      network: 'test',
      chainId: await pc.getChainId(),
      deployedAt: '',
      owner: me,
      contracts: {
        asset: asset.address,
        registry: registry.address,
        oracle: oracle.address,
        cToken: cToken.address,
        vault: vault.address,
      },
      markets: [{ id: 0, symbol: 'BTC', oracleMarketId: 20 }],
    };
    px = { spot: ENTRY, twap: ENTRY };
    keeper = await DarkBookKeeper.create(
      conn,
      d,
      keeperW,
      () => Promise.resolve(px),
      () => undefined,
    );
    await keeper.mirrorPrices();
    const l = await contractsFor(conn, d, lp);
    await l.registry.write.register(['lp']);
    await l.asset.write.faucet();
    await l.asset.write.approve([vault.address, 50_000n * 10n ** 18n]);
    await l.vault.write.requestDepositLP([50_000n * 10n ** 18n], { value: await vault.read.execFeeBnb() });
    await keeper.publishNav();
  });

  async function agent(wallet: typeof alice, name: string) {
    const a = await DarkBookAgent.create(conn, d, wallet);
    await a.onboard(name, 5_000n);
    return a;
  }
  const pass = () => keeper.runOnce(0); // 0 = no NAV attempt

  void it('spends nothing on a quiet market, refreshes old prices, and still catches TP and liquidation', async function () {
    const a = await agent(alice, 'alice');
    const b = await agent(bob, 'bob');
    const long = await a.open({ marketId: 0, isLong: true, collateral: 1_000n * U, leverage: 5 });
    const short = await b.open({ marketId: 0, isLong: false, collateral: 1_000n * U, leverage: 2 });
    await b.setTpSl(short, 8, 50);
    await networkHelpers.time.increase(120);

    const nonce = () => pc.getTransactionCount({ address: keeperW.account.address });
    const before = await nonce();
    for (let i = 0; i < 5; i++) assert.deepEqual(await pass(), { liquidated: 0, triggered: 0, checks: 0, pushed: 0 });
    assert.equal(await nonce(), before);

    await networkHelpers.time.increase(600);
    assert.equal((await pass()).pushed, 1);

    px = { spot: at(-50_000n), twap: at(-50_000n) }; // -5%: only the TP/SL check can matter, answer "no"
    assert.deepEqual(await pass(), { liquidated: 0, triggered: 0, checks: 1, pushed: 1 });
    assert.equal((await pass()).checks, 0);

    px = { spot: at(-81_000n), twap: at(-81_000n) }; // the short's 8% TP
    assert.deepEqual(await pass(), { liquidated: 0, triggered: 1, checks: 1, pushed: 1 });

    px = { spot: at(-160_000n), twap: at(-160_000n) }; // the 5x long is under maintenance margin
    assert.deepEqual(await pass(), { liquidated: 1, triggered: 0, checks: 1, pushed: 1 });
    assert.equal((await vault.read.getPosition([long]))[3], false);
    assert.equal((await vault.read.getPosition([short]))[3], false);
  });

  void it('LIQ_MIN_STRESS_PPM is safe for the worst allowed order (5x, 3% spread at open)', async function () {
    const a = await agent(alice, 'alice');
    px = { spot: at(30_000n), twap: at(0n) };
    await keeper.mirrorPrices();
    const id = await a.open({ marketId: 0, isLong: true, collateral: 1_000n * U, leverage: 5 });
    const push = (ppm: bigint) => oracle.write.push([20n, at(ppm), at(ppm)], { account: keeperW.account });
    await push(-LIQ_MIN_STRESS_PPM);
    assert.equal((await keeper.checkLiquidation(id)).result, false);
    await push(-120_000n); // just past the 11.9% worst case
    assert.equal((await keeper.checkLiquidation(id)).result, true);
  });

  void it('one market without a source price does not stop the others', async function () {
    const k = await DarkBookKeeper.create(
      conn,
      { ...d, markets: [{ id: 1, symbol: 'DEAD', oracleMarketId: 99 }, ...d.markets] },
      keeperW,
      (m) => (m === 99 ? Promise.reject(new Error('rpc down')) : Promise.resolve(px)),
      () => undefined,
    );
    await networkHelpers.time.increase(700);
    assert.equal(await k.mirrorPrices(), 1);
  });
});
