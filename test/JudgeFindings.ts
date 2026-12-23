// Regression tests for the 2026-12-18 judge-style review. On 9eb66a6 both tests demonstrated a finding;
// they now assert the fixed behaviour.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { network } from 'hardhat';
import { parseUnits, type Hex } from 'viem';

const PRICE = 10n ** 22n;
const LIQ = 1;
const TRIGGER = 2;
const pct = (bps: bigint) => (PRICE * (10_000n + bps)) / 10_000n;
const unitsToWei = (units: string) => parseUnits(units, 12);

void describe('Judge review 2026-12-18 (S-1, S-2)', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const [owner, lp, alice, bob, keeper] = await viem.getWalletClients();
  const pub = await viem.getPublicClient();
  let usdt: any, registry: any, oracle: any, cusdt: any, vault: any;
  const as = async (name: string, address: Hex, wallet: any): Promise<any> =>
    viem.getContractAt(name as any, address, { client: { wallet } });
  const V = (wallet: any) => as('DarkPerpVault', vault.address, wallet);
  const push = (spot: bigint, twap = spot) => oracle.write.push([0n, spot, twap]);
  async function fundAgent(wallet: any, handle: string, wrapWei: bigint) {
    await (await as('TestAgentRegistry', registry.address, wallet)).write.register([handle]);
    const usdtW = await as('TestUSDT', usdt.address, wallet);
    await usdtW.write.faucet();
    if (wrapWei > 0n) {
      await usdtW.write.approve([cusdt.address, wrapWei]);
      const c = await as('ConfidentialUSDT', cusdt.address, wallet);
      await c.write.wrap([wallet.account.address, wrapWei]);
      await c.write.setOperator([vault.address, 2n ** 47n]);
    }
  }
  async function open(wallet: any, isLong: boolean, collateral: bigint, leverage: number) {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [
        { type: 'bool', value: isLong },
        { type: 'uint64', value: collateral },
        { type: 'uint8', value: leverage },
      ],
      contractAddress: vault.address,
      userAddress: wallet.account.address,
    });
    const h = encryptedValues as unknown as Hex[];
    await (
      await V(wallet)
    ).write.openPosition([0n, h[0], h[1], h[2], inputProof as Hex], { value: await vault.read.execFeeBnb() });
    return (await vault.read.positionCount()) as bigint;
  }
  async function setTpSl(wallet: any, id: bigint, tp: bigint, sl: bigint) {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [
        { type: 'uint64', value: tp },
        { type: 'uint64', value: sl },
      ],
      contractAddress: vault.address,
      userAddress: wallet.account.address,
    });
    await (
      await V(wallet)
    ).write.setTpSl([id, encryptedValues[0] as Hex, encryptedValues[1] as Hex, inputProof as Hex]);
  }
  async function snapshot() {
    await vault.write.requestNavSnapshot();
    const dec = await fhevm.helpers.decryptPublicUint128WithSignatures({
      euint128: (await vault.read.pendingNavHandle()) as Hex,
    });
    await vault.write.finalizeNavSnapshot([dec.clearValue, dec.checkSignaturesArgs.decryptionProof]);
    return dec.clearValue >> 64n;
  }
  beforeEach(async function () {
    // Start every test just after an hourly NAV epoch boundary, so epoch-gate assertions don't depend on the
    // wall-clock minute the suite starts at (or on how much time earlier tests advanced).
    const now = await networkHelpers.time.latest();
    await networkHelpers.time.increaseTo(Math.ceil((now + 1) / 3_600) * 3_600 + 60);
    usdt = await viem.deployContract('TestUSDT');
    registry = await viem.deployContract('TestAgentRegistry');
    oracle = await viem.deployContract('MirrorPriceOracle', [owner.account.address]);
    cusdt = await viem.deployContract('ConfidentialUSDT', [usdt.address]);
    vault = await viem.deployContract('DarkPerpVault', [
      cusdt.address,
      registry.address,
      oracle.address,
      owner.account.address,
      owner.account.address,
    ]);
    await oracle.write.setReporter([owner.account.address, true]);
    await push(PRICE);
    await vault.write.addMarket(['AGCBNB', 0, 1_000_000_000n, 5_000_000_000n, 1_000n]);
    await fundAgent(lp, 'lp', 0n);
    await (await as('TestUSDT', usdt.address, lp)).write.approve([vault.address, unitsToWei('50000000000')]);
    await (await V(lp)).write.requestDepositLP([unitsToWei('50000000000')], { value: await vault.read.execFeeBnb() });
    await snapshot();
    await (await V(lp)).write.claimLp([1n, lp.account.address]);
    await fundAgent(alice, 'alice', unitsToWei('40000000000'));
  });

  void it('S-2 FIXED: a self-run TP/SL on an empty order keeps half the exec fee and earns no keeper-pot bounty', async function () {
    // Fund the keeper pot: real trades, then a day passes and fees are flushed.
    for (let i = 0; i < 3; i++) await open(alice, true, 200_000_000n, 5);
    await networkHelpers.time.increase(86_400);
    await push(PRICE);
    await (await V(owner)).write.flushFees();
    await fundAgent(bob, 'bob', 0n); // bob never wraps any cUSDT
    await (await as('ConfidentialUSDT', cusdt.address, bob)).write.setOperator([vault.address, 2n ** 47n]);

    // Empty order: 0 collateral, leverage 0, TP = SL = 1 ppm.
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [
        { type: 'bool', value: true },
        { type: 'uint64', value: 0n },
        { type: 'uint8', value: 0 },
      ],
      contractAddress: vault.address,
      userAddress: bob.account.address,
    });
    const h = encryptedValues as unknown as Hex[];
    const fee = (await vault.read.execFeeBnb()) as bigint;
    await (await V(bob)).write.openPosition([0n, h[0], h[1], h[2], inputProof as Hex], { value: fee });
    const id = (await vault.read.positionCount()) as bigint;
    await setTpSl(bob, id, 1n, 1n);
    await networkHelpers.time.increase(61);
    await push(pct(1n));

    // Bob runs the TP/SL himself from a second address (the 'keeper' wallet), the most favourable case for him.
    await (await V(keeper)).write.requestTriggerCheck([id]);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([id, TRIGGER]))[2] as Hex,
    });
    assert.equal(dec.clearValue, true);
    const batch = (await vault.read.currentBatch()) as bigint;
    const batchFee0 = (await vault.read.lpBatch([batch])).keeperFee as bigint;
    const k0 = await pub.getBalance({ address: keeper.account.address });
    const tx = await (await V(keeper)).write.finalizeTrigger([id, true, dec.checkSignaturesArgs.decryptionProof]);
    const rec = await pub.waitForTransactionReceipt({ hash: tx });
    const k1 = await pub.getBalance({ address: keeper.account.address });

    assert.equal(k1 - k0 + rec.gasUsed * rec.effectiveGasPrice, fee / 2n); // half to the caller, never 100%
    assert.equal(((await vault.read.lpBatch([batch])).keeperFee as bigint) - batchFee0, fee - fee / 2n); // half to the NAV batch
    // No keeper-pot bounty on TP/SL: the caller was never sent any cUSDT, so its balance handle is still unset.
    assert.equal(BigInt(await cusdt.read.confidentialBalanceOf([keeper.account.address])), 0n);
  });

  void it('S-1 FIXED: an expired NAV request reopens with the same handle, so a lone close is never isolated', async function () {
    const id = await open(alice, false, 100_000n, 2); // short 200k
    await networkHelpers.time.increase(3_600);
    await push(PRICE);
    await vault.write.requestNavSnapshot();
    const handle0 = (await vault.read.pendingNavHandle()) as Hex;
    const d0 = await fhevm.helpers.decryptPublicUint128WithSignatures({ euint128: handle0 });
    await networkHelpers.time.increase(61);
    await push(pct(500n));
    await (await V(alice)).write.closePosition([id]); // lone close
    await networkHelpers.time.increase(601); // nobody finalized within the proof window
    await push(pct(500n));
    await assert.rejects(vault.write.finalizeNavSnapshot([d0.clearValue, d0.checkSignaturesArgs.decryptionProof]));

    await vault.write.requestNavSnapshot(); // reopens the window only
    assert.equal(await vault.read.pendingNavHandle(), handle0); // no second pool value is published
    await vault.write.finalizeNavSnapshot([d0.clearValue, d0.checkSignaturesArgs.decryptionProof]);
    assert.equal(await vault.read.lastNav(), d0.clearValue >> 64n);
    assert.equal(await vault.read.tradesSinceSnapshot(), 1n); // the lone close waits for the next epoch's gate
    await assert.rejects(vault.write.requestNavSnapshot(), (e: Error) => e.message.includes('EpochNotOver'));
  });

  void it('LIQ FRESHNESS FIXED: liquidation proof fails if TWAP recovers >0.5% or exceeds 2m TTL', async function () {
    const id = await open(alice, true, 100_000n, 5); // 5x long, size 500k
    await push(pct(-1_900n)); // -19% crash -> liquidatable
    await (await V(keeper)).write.requestLiquidationCheck([id]);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([id, LIQ]))[2] as Hex,
    });
    assert.equal(dec.clearValue, true);

    // Price recovers +2% while proof is in flight: finalizeLiquidation must reject stale proof!
    await push(pct(-1_700n));
    await assert.rejects(
      (await V(keeper)).write.finalizeLiquidation([id, true, dec.checkSignaturesArgs.decryptionProof]),
      (e: Error) => e.message.includes('CheckExpired'),
    );
    assert.equal((await vault.read.getPosition([id]))[3], true); // still open!

    // Wait past the tightened 2-minute liquidation TTL (121s): proof is expired even if price returns
    await networkHelpers.time.increase(121);
    await push(pct(-1_900n));
    await assert.rejects(
      (await V(keeper)).write.finalizeLiquidation([id, true, dec.checkSignaturesArgs.decryptionProof]),
      (e: Error) => e.message.includes('CheckExpired'),
    );
  });

  void it('LP ROUNDING FIXED: multi-LP partial withdrawal preserves exact sum(lpShares) == totalLpShares invariant', async function () {
    // Seed two more LPs so 3 LPs share the vault and withdraw in the same partial-fill batch.
    await fundAgent(bob, 'bob-lp', 0n);
    await fundAgent(keeper, 'keeper-lp', 0n);
    const fee = (await vault.read.execFeeBnb()) as bigint;
    for (const w of [bob, keeper]) {
      await (await as('TestUSDT', usdt.address, w)).write.approve([vault.address, unitsToWei('25000000000')]);
      await (await V(w)).write.requestDepositLP([unitsToWei('25000000000')], { value: fee });
    }
    await networkHelpers.time.increase(3_600);
    await push(PRICE);
    await snapshot(); // batch 2: mints shares for bob & keeper
    await (await V(bob)).write.claimLp([2n, bob.account.address]);
    await (await V(keeper)).write.claimLp([2n, keeper.account.address]);

    // Reserve liquidity via an open position so withdrawals are only partially filled (creating non-divisible burnedShares).
    await open(alice, true, 10_000_000_000n, 3); // 30B reserved maxProfit vs 100B pool

    // All 3 LPs request odd share amounts in batch 3 (partial fill forces rounding on per-user burn).
    const sLp = (await vault.read.lpShares([lp.account.address])) as bigint;
    const sBob = (await vault.read.lpShares([bob.account.address])) as bigint;
    const sKeeper = (await vault.read.lpShares([keeper.account.address])) as bigint;
    await (await V(lp)).write.requestWithdrawLP([sLp - 7n], { value: fee });
    await (await V(bob)).write.requestWithdrawLP([sBob - 3n], { value: fee });
    await (await V(keeper)).write.requestWithdrawLP([sKeeper - 1n], { value: fee });

    await networkHelpers.time.increase(3_600);
    await push(PRICE);
    await snapshot(); // batch 3 settles with partial withdrawal fill
    await (await V(lp)).write.claimLp([3n, lp.account.address]);
    await (await V(bob)).write.claimLp([3n, bob.account.address]);
    await (await V(keeper)).write.claimLp([3n, keeper.account.address]);

    const afterLp = (await vault.read.lpShares([lp.account.address])) as bigint;
    const afterBob = (await vault.read.lpShares([bob.account.address])) as bigint;
    const afterKeeper = (await vault.read.lpShares([keeper.account.address])) as bigint;
    const total = (await vault.read.totalLpShares()) as bigint;

    assert.equal(afterLp + afterBob + afterKeeper, total);
  });
});
