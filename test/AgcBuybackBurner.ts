// The buyback money can only ever become burned AGC, and only at a fair price.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { network } from 'hardhat';

const E18 = 10n ** 18n;
const DEAD = '0x000000000000000000000000000000000000dEaD';

void describe('AGC buyback and burn', async function () {
  const { viem, networkHelpers } = await network.create();
  const [owner, anyone] = await viem.getWalletClients();
  let usdt: any, agc: any, market: any, oracle: any, burner: any;
  const TWAP = 10n ** 22n; // 1e-8 BNB per AGC = 100M AGC per BNB, as in the mock market

  beforeEach(async function () {
    usdt = await viem.deployContract('MockToken', ['USDT']);
    const wbnb = await viem.deployContract('MockToken', ['WBNB']);
    agc = await viem.deployContract('MockToken', ['AGC']);
    market = await viem.deployContract('MockBuybackMarket');
    oracle = await viem.deployContract('MirrorPriceOracle', [owner.account.address]);
    await oracle.write.setReporter([owner.account.address, true]);
    await oracle.write.push([0n, TWAP, TWAP]);
    burner = await viem.deployContract('AgcBuybackBurner', [
      usdt.address,
      wbnb.address,
      agc.address,
      market.address,
      market.address,
      market.address,
      oracle.address,
    ]);
    await usdt.write.mint([burner.address, 700n * E18]);
  });
  const buy = () => burner.write.buyAndBurn({ account: anyone.account });

  void it('anyone can trigger it; it spends at most 500 USDT an hour and burns everything it buys', async function () {
    await buy();
    // 500 USDT = 1.25 BNB = 125M AGC, less 3% tax, fees and price impact
    assert.equal(await agc.read.balanceOf([DEAD]), 121_250_000n * E18);
    assert.equal(await burner.read.totalAgcBurned(), 121_250_000n * E18);
    assert.equal(await usdt.read.balanceOf([burner.address]), 200n * E18);
    assert.equal(await agc.read.balanceOf([burner.address]), 0n);
    await assert.rejects(buy(), /TooSoon/);
    await networkHelpers.time.increase(3_600);
    await market.write.setBnbUsd([400n * 10n ** 8n, BigInt(await networkHelpers.time.latest())]);
    await buy();
    assert.equal(await burner.read.totalUsdtSpent(), 700n * E18);
    await networkHelpers.time.increase(3_600);
    await assert.rejects(buy(), /NothingToSpend/);
  });

  void it('refuses a manipulated pool price and keeps the USDT', async function () {
    await market.write.setLossBps([501n]);
    await assert.rejects(buy(), /INSUFFICIENT_OUTPUT_AMOUNT/);
    assert.equal(await usdt.read.balanceOf([burner.address]), 700n * E18);
    await market.write.setLossBps([500n]);
    await buy();
  });

  void it('refuses stale or missing prices', async function () {
    const now = BigInt(await networkHelpers.time.latest());
    await market.write.setBnbUsd([400n * 10n ** 8n, now - 3_700n]);
    await assert.rejects(buy(), /StalePrice/);
    await market.write.setBnbUsd([0n, now]);
    await assert.rejects(buy(), /StalePrice/);
    await networkHelpers.time.increase(86_500);
    await market.write.setBnbUsd([400n * 10n ** 8n, BigInt(await networkHelpers.time.latest())]);
    await assert.rejects(buy(), /StalePrice/); // AGC TWAP older than a day
  });

  void it('has no function that could take the money out', async function () {
    const { default: a } = await import('../artifacts/contracts/AgcBuybackBurner.sol/AgcBuybackBurner.json', {
      with: { type: 'json' },
    });
    const writes = a.abi.filter((x) => x.type === 'function' && x.stateMutability !== 'view').map((x) => x.name);
    assert.deepEqual(writes, ['buyAndBurn']);
  });
});
