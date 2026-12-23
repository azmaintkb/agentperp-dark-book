// The AGC buyback share: 20% of trade fees must reach the buyback wallet as public USDT, 5% the treasury.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';

import { contractsFor, DarkBookAgent, DarkBookKeeper, type Deployment } from '../scripts/lib/darkbook.js';

const U = 1_000_000n;
const PRICE = 10n ** 30n;

void describe('AGC buyback share of trading fees', async function () {
  const conn = await network.create();
  const { viem, networkHelpers } = conn;
  const [owner, lp, alice, keeperW, buyback, treasury, stranger] = await viem.getWalletClients();

  void it('sends 65% to LPs, 20% to AGC buybacks as USDT, 10% to keepers and 5% to the treasury', async function () {
    const me = owner.account.address;
    const asset = await viem.deployContract('TestUSDT');
    const registry = await viem.deployContract('TestAgentRegistry');
    const oracle = await viem.deployContract('MirrorPriceOracle', [me]);
    const cToken = await viem.deployContract('ConfidentialUSDT', [asset.address]);
    const splitter = await viem.deployContract('AgcFeeSplitter', [
      cToken.address,
      me,
      buyback.account.address,
      treasury.account.address,
    ]);
    const vault = await viem.deployContract('DarkPerpVault', [
      cToken.address,
      registry.address,
      oracle.address,
      me,
      splitter.address,
    ]);
    await vault.write.addMarket(['BTC', 20, 15_000n * U, 75_000n * U, 10n * U]);
    await oracle.write.setReporter([keeperW.account.address, true]);
    const d: Deployment = {
      network: 'test',
      chainId: await (await viem.getPublicClient()).getChainId(),
      deployedAt: '',
      owner: me,
      contracts: {
        asset: asset.address,
        registry: registry.address,
        oracle: oracle.address,
        cToken: cToken.address,
        vault: vault.address,
        feeSplitter: splitter.address,
      },
      markets: [{ id: 0, symbol: 'BTC', oracleMarketId: 20 }],
    };
    const keeper = await DarkBookKeeper.create(
      conn,
      d,
      keeperW,
      () => Promise.resolve({ spot: PRICE, twap: PRICE }),
      () => undefined,
      0,
    );
    await keeper.mirrorPrices();
    const l = await contractsFor(conn, d, lp);
    await l.registry.write.register(['lp']);
    await l.asset.write.faucet();
    await l.asset.write.approve([vault.address, 50_000n * 10n ** 18n]);
    await l.vault.write.requestDepositLP([50_000n * 10n ** 18n], { value: await vault.read.execFeeBnb() });
    await keeper.publishNav();

    const a = await DarkBookAgent.create(conn, d, alice);
    await a.onboard('alice', 10_000n);
    const order = { marketId: 0, isLong: true, collateral: 1_000n * U, leverage: 5 }; // 5 USDT fee each
    await a.open(order);
    await a.open(order);
    await networkHelpers.time.increase(86_400);
    await keeper.runOnce();
    const flushedAt = await vault.read.lastFeeFlushAt();
    await a.open(order);
    await a.open(order); // 4 trades: 20 USDT of fees
    await keeper.runOnce();
    assert.ok((await vault.read.lastFeeFlushAt()) > flushedAt, 'flushes once 3 or more trades are mixed');

    // Not before a week has passed, for anyone.
    const s = await viem.getContractAt('AgcFeeSplitter', splitter.address, { client: { wallet: stranger } });
    await assert.rejects(s.write.distribute(), /TooSoon/);
    assert.equal(await asset.read.balanceOf([buyback.account.address]), 0n);

    await networkHelpers.time.increase(7 * 86_400);
    await keeper.runOnce();
    assert.equal(await asset.read.balanceOf([buyback.account.address]), 4n * 10n ** 18n); // 20% of 20 USDT
    const t = await DarkBookAgent.create(conn, d, treasury);
    assert.equal(await t.balance(), 1n * U); // 5%
    assert.equal(await vault.read.lastNav(), 50_000n * U + 13n * U); // 65%
    await assert.rejects(s.write.setRecipients([stranger.account.address, stranger.account.address]));
  });
});
