// Reproductions for the 2026-12-15 independent review of DarkPerpVault.
// On 8426d39 every test here demonstrated a finding (see the review report linked from the PR). Tests marked FIXED now assert
// the fixed behaviour; OPEN / RESIDUAL tests still demonstrate what is left (see README, "Known limits").
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { network } from 'hardhat';
import { parseUnits, type Hex } from 'viem';

const PRICE = 10n ** 22n;
const TRIGGER = 2;
const pct = (bps: bigint) => (PRICE * (10_000n + bps)) / 10_000n;

// Amounts are cUSDT units (6 decimals); the public test USDT has 18, so 1 unit = 1e12 wei.
const unitsToWei = (units: string) => parseUnits(units, 12);

void describe('Audit findings (reproductions)', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const [owner, lp, alice, bob, keeper] = await viem.getWalletClients();

  let usdt: any, registry: any, oracle: any, cusdt: any, vault: any;

  const as = async (name: string, address: Hex, wallet: any): Promise<any> =>
    viem.getContractAt(name as any, address, { client: { wallet } });
  const V = (wallet: any) => as('DarkPerpVault', vault.address, wallet);

  async function push(spot: bigint, twap = spot) {
    await oracle.write.push([0n, spot, twap]);
  }

  async function fundAgent(wallet: any, handle: string, wrapWei: bigint) {
    await (await as('TestAgentRegistry', registry.address, wallet)).write.register([handle]);
    const usdtW = await as('TestUSDT', usdt.address, wallet);
    await usdtW.write.faucet();
    if (wrapWei > 0n) {
      await usdtW.write.approve([cusdt.address, wrapWei]);
      const cTokenW = await as('ConfidentialUSDT', cusdt.address, wallet);
      await cTokenW.write.wrap([wallet.account.address, wrapWei]);
      await cTokenW.write.setOperator([vault.address, 2n ** 47n]);
    }
  }

  async function open(wallet: any, isLong: boolean, collateral: bigint, leverage: number, marketId = 0n) {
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
    const fee = (await vault.read.execFeeBnb()) as bigint;
    const hash = await (
      await V(wallet)
    ).write.openPosition([marketId, h[0], h[1], h[2], inputProof as Hex], {
      value: fee,
    });
    return { id: (await vault.read.positionCount()) as bigint, hash };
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

  const decrypt64 = (handle: Hex, wallet: any, contract = vault.address) =>
    fhevm.helpers.decryptUint64({ euint64: handle, contractAddress: contract, userAddress: wallet.account.address });
  const sizeOf = async (id: bigint, wallet: any) => decrypt64((await vault.read.getPosition([id]))[7] as Hex, wallet);
  const tokenBalance = async (wallet: any) =>
    decrypt64(await cusdt.read.confidentialBalanceOf([wallet.account.address]), wallet, cusdt.address);

  const EPOCH = 3_600;
  const lpV = () => V(lp);

  /** Anyone: request + publicly decrypt + finalize a NAV snapshot. Returns (pool, withdrawal fill). */
  async function snapshot() {
    await vault.write.requestNavSnapshot();
    const dec = await fhevm.helpers.decryptPublicUint128WithSignatures({
      euint128: (await vault.read.pendingNavHandle()) as Hex,
    });
    await vault.write.finalizeNavSnapshot([dec.clearValue, dec.checkSignaturesArgs.decryptionProof]);
    return { pool: dec.clearValue >> 64n, fill: dec.clearValue & ((1n << 64n) - 1n) };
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
    await (await as('TestUSDT', usdt.address, lp)).write.approve([vault.address, unitsToWei('5000000')]);
    await (
      await lpV()
    ).write.requestDepositLP([unitsToWei('5000000')], {
      value: (await vault.read.execFeeBnb()) as bigint,
    });
    await snapshot();
    await (await lpV()).write.claimLp([1n, lp.account.address]);
    await fundAgent(alice, 'alice', unitsToWei('1000000'));
  });

  // ---------------------------------------------------------------- H-1
  void it('H-1 FIXED: a pending NAV request can no longer be overwritten by a third party', async function () {
    await (await lpV()).write.requestWithdrawLP([1_000n], { value: (await vault.read.execFeeBnb()) as bigint });
    await networkHelpers.time.increase(EPOCH);

    // keeper requests and fetches the KMS proof
    await (await V(keeper)).write.requestNavSnapshot();
    const keeperHandle = (await vault.read.pendingNavHandle()) as Hex;
    const dec = await fhevm.helpers.decryptPublicUint128WithSignatures({ euint128: keeperHandle });

    // on 8426d39 bob's call replaced the handle and voided the keeper's proof; now it reverts
    await assert.rejects((await V(bob)).write.requestNavSnapshot());
    assert.equal(await vault.read.pendingNavHandle(), keeperHandle);
    await (await V(keeper)).write.finalizeNavSnapshot([dec.clearValue, dec.checkSignaturesArgs.decryptionProof]);
    await (await lpV()).write.claimLp([2n, lp.account.address]);
    assert.equal(await tokenBalance(lp), 1_000n);
  });

  void it('H-1b FIXED: a trade between NAV request and finalize no longer voids the proof', async function () {
    await networkHelpers.time.increase(EPOCH);
    await push(PRICE);
    await vault.write.requestNavSnapshot();
    const dec = await fhevm.helpers.decryptPublicUint128WithSignatures({
      euint128: (await vault.read.pendingNavHandle()) as Hex,
    });
    const { id } = await open(alice, true, 0n, 1); // free rejected order: used to void the pending NAV
    assert.equal(await sizeOf(id, alice), 0n);
    await vault.write.finalizeNavSnapshot([dec.clearValue, dec.checkSignaturesArgs.decryptionProof]);
    assert.equal(await vault.read.navPending(), false);
  });

  // ---------------------------------------------------------------- H-2
  void it('H-2 FIXED: the |spot - TWAP| spread charged at open removes the lagging-TWAP arbitrage', async function () {
    await push(pct(290n), PRICE); // spot +2.9%, TWAP not yet (opens above a 3% spread now revert, see N-1)
    const { id } = await open(alice, true, 100_000n, 5); // entry = TWAP = PRICE
    await networkHelpers.time.increase(61);
    await push(pct(290n)); // TWAP converges to the spot that was already public at open
    await (await V(alice)).write.closePosition([id]);
    // on 8426d39 this paid the lag risk-free; the 2.9% spread charged at open now eats it
    assert.ok((await tokenBalance(alice)) < 1_000_000n);
  });

  // ---------------------------------------------------------------- H-3
  void it('H-3 FIXED: NAV can no longer bracket a single trade, and opens are invisible in it', async function () {
    const { id } = await open(alice, false, 100_000n, 2); // secret: short, size 200k
    await fundAgent(bob, 'bob', unitsToWei('1000000'));
    const b1 = await open(bob, true, 150_000n, 3);
    const b2 = await open(bob, false, 50_000n, 1);
    // same epoch: no second snapshot
    await assert.rejects(vault.write.requestNavSnapshot(), (e: Error) => e.message.includes('EpochNotOver'));
    await networkHelpers.time.increase(EPOCH);
    const s0 = await snapshot(); // opens don't move the pool and free liquidity isn't published
    assert.equal(s0.pool, 5_000_000n);
    assert.equal(s0.fill, 0n);

    await push(pct(500n));
    await (await V(alice)).write.closePosition([id]);
    await networkHelpers.time.increase(EPOCH);
    // one close is not enough to publish: the pool change would be exactly alice's PnL
    await assert.rejects(vault.write.requestNavSnapshot(), (e: Error) => e.message.includes('NotEnoughActivity'));
    await push(pct(500n));
    await (await V(bob)).write.closePosition([b1.id]);
    await (await V(bob)).write.closePosition([b2.id]);
    await snapshot(); // three closes mixed into one pool change
  });

  void it('H-3 RESIDUAL: an attacker who pads an epoch with its own known trades can still isolate one close', async function () {
    const { id } = await open(alice, false, 100_000n, 2); // secret: short 200k
    await fundAgent(bob, 'bob', unitsToWei('1000000'));
    const pad1 = await open(bob, true, 0n, 1);
    const pad2 = await open(bob, true, 0n, 1);
    await networkHelpers.time.increase(EPOCH);
    const s0 = await snapshot();
    await push(pct(500n)); // +5%
    await (await V(alice)).write.closePosition([id]);
    // bob pads the epoch with two empty positions of his own (PnL 0, known to him), so it reaches 3 closes
    await (await V(bob)).write.closePosition([pad1.id]);
    await (await V(bob)).write.closePosition([pad2.id]);
    await networkHelpers.time.increase(EPOCH);
    const s1 = await snapshot();
    // the whole pool change is alice's: up move + pool gain -> short, |delta| / 5% -> size
    const delta = s1.pool - s0.pool;
    assert.ok(delta > 0n);
    const inferred = (delta * 10_000n) / 500n;
    assert.ok(inferred >= 200_000n && inferred < 201_000n);
  });

  // ---------------------------------------------------------------- M-1
  void it('M-1 FIXED: the TP/SL path now respects MIN_HOLD', async function () {
    const { id } = await open(alice, true, 100_000n, 5);
    const openedAt = (await vault.read.getPosition([id]))[2] as bigint;
    await setTpSl(alice, id, 1n, 1n); // trigger on any move
    await push(pct(300n)); // oracle update the agent saw coming
    assert.ok(BigInt(await networkHelpers.time.latest()) - openedAt < 60n);
    await assert.rejects((await V(alice)).write.requestTriggerCheck([id]), (e: Error) =>
      e.message.includes('MinHoldNotMet'),
    );
    assert.equal((await vault.read.getPosition([id]))[3], true);
  });

  void it('M-2 FIXED: a trigger settles at the mark price at finalize, not the price locked at request', async function () {
    const { id } = await open(alice, true, 100_000n, 5);
    await setTpSl(alice, id, 1n, 1n);
    await networkHelpers.time.increase(61);
    await push(pct(1_000n)); // +10%: lock it
    await (await V(alice)).write.requestTriggerCheck([id]);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([id, TRIGGER]))[2] as Hex,
    });
    // price then crashes -15%; 9 minutes later the trader finalizes at the locked +10% price
    await networkHelpers.time.increase(540);
    await push(pct(-1_500n));
    await (await V(alice)).write.finalizeTrigger([id, true, dec.checkSignaturesArgs.decryptionProof]);
    // on 8426d39 this paid ~+49k as if still +10%; now it settles at -15% (a 75k loss)
    assert.ok((await tokenBalance(alice)) < 1_000_000n - 70_000n);
  });

  // ---------------------------------------------------------------- M-3
  void it('M-3 FIXED (partly): fees can be flushed only once a day, not right after a single trade', async function () {
    await open(alice, true, 100_000n, 5); // size 500k -> fee 500
    // on 8426d39 an immediate flush paid the recipient 25 = 5% of this one trade's fee (size within ~4%)
    await assert.rejects((await V(owner)).write.flushFees(), (e: Error) => e.message.includes('FlushTooSoon'));
  });

  // ---------------------------------------------------------------- M-4
  void it('M-4 FIXED (partly): a queued LP deposit is priced after the loss is realized', async function () {
    const { id } = await open(alice, true, 100_000n, 5); // size 500k
    await push(pct(-1_500n), pct(-1_500n)); // -15%: unrealized loss 75k
    await (await as('TestUSDT', usdt.address, alice)).write.approve([vault.address, unitsToWei('5000000')]);
    await (
      await V(alice)
    ).write.requestDepositLP([unitsToWei('5000000')], {
      value: (await vault.read.execFeeBnb()) as bigint,
    });
    await networkHelpers.time.increase(61);
    await push(pct(-1_500n), pct(-1_500n));
    await (await V(alice)).write.closePosition([id]); // loss goes to the pool BEFORE her deposit executes
    await networkHelpers.time.increase(24 * EPOCH); // lone-trade epoch: snapshotted after the quiet window
    await snapshot();
    await (await V(alice)).write.claimLp([2n, alice.account.address]);
    const shares = (await vault.read.lpShares([alice.account.address])) as bigint;
    const value = (shares * ((await vault.read.lastNav()) as bigint)) / ((await vault.read.totalLpShares()) as bigint);
    // on 8426d39 she got back ~37.5k of her 75k loss; now her shares are worth what she paid in
    assert.ok(value <= 5_000_000n, `value ${value}`);
  });

  // ---------------------------------------------------------------- M-5
  void it('M-5 OPEN: probing the encrypted OI cap reveals which side another trader is on', async function () {
    // market 1: per-side OI cap 1M
    await vault.write.addMarket(['TIGHT', 0, 1_000_000n, 1_000_000n, 1_000n]);
    await open(alice, true, 200_000n, 3, 1n); // secret: long 600k
    await fundAgent(bob, 'bob', unitsToWei('1000000'));
    const probeLong = await open(bob, true, 100_000n, 5, 1n); // long 500k
    const probeShort = await open(bob, false, 100_000n, 5, 1n); // short 500k
    // bob decrypts his own probes: long rejected (OI > 500k on the long side), short accepted
    assert.equal(await sizeOf(probeLong.id, bob), 0n);
    assert.equal(await sizeOf(probeShort.id, bob), 500_000n);
  });

  // ---------------------------------------------------------------- HCU
  void it('HCU of every FHE entry point stays under 20M / 5M depth', async function () {
    const report: Record<string, { globalHCU: number; maxHCUDepth: number }> = {};
    const m = async (name: string, hash: Hex) => (report[name] = await fhevm.computeTransactionHCU(hash));
    const { id, hash } = await open(alice, true, 100_000n, 5);
    await m('openPosition', hash);
    const enc = await fhevm.client.encryptValues({
      values: [{ type: 'uint64', value: 1n }],
      contractAddress: vault.address,
      userAddress: alice.account.address,
    });
    await m(
      'addCollateral',
      await (await V(alice)).write.addCollateral([id, enc.encryptedValues[0] as Hex, enc.inputProof as Hex]),
    );
    await setTpSl(alice, id, 50_000n, 50_000n);
    await networkHelpers.time.increase(61);
    await m('requestLiquidationCheck', await vault.write.requestLiquidationCheck([id]));
    await m('requestTriggerCheck', await vault.write.requestTriggerCheck([id]));
    await (
      await lpV()
    ).write.requestWithdrawLP([1_000_000n], {
      value: (await vault.read.execFeeBnb()) as bigint,
    }); // worst case: the snapshot also sizes an LP exit
    await networkHelpers.time.increase(86_400);
    await m('requestNavSnapshot(+exit)', await vault.write.requestNavSnapshot());
    await m('flushFees', await vault.write.flushFees());
    await push(PRICE);
    await push(pct(-1_900n));
    await networkHelpers.time.increase(601);
    await vault.write.requestLiquidationCheck([id]);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([id, 1]))[2] as Hex,
    });
    await m(
      'finalizeLiquidation',
      await vault.write.finalizeLiquidation([id, true, dec.checkSignaturesArgs.decryptionProof]),
    );
    const t = await open(alice, true, 100_000n, 5);
    await setTpSl(alice, t.id, 1n, 1n);
    await networkHelpers.time.increase(61);
    await push(pct(-1_800n));
    await vault.write.requestTriggerCheck([t.id]);
    const d2 = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([t.id, 2]))[2] as Hex,
    });
    await m(
      'finalizeTrigger(settle)',
      await vault.write.finalizeTrigger([t.id, true, d2.checkSignaturesArgs.decryptionProof]),
    );
    for (const [k, v] of Object.entries(report)) {
      console.log(`      ${k.padEnd(26)} HCU=${v.globalHCU} depth=${v.maxHCUDepth}`);
      assert.ok(v.globalHCU < 20_000_000 && v.maxHCUDepth < 5_000_000);
    }
  });

  // ---------------------------------------------------------------- PR 2 re-review
  void it('R-1 FIXED: an exit queue larger than free liquidity fills in coarse steps, so reserved stays hidden', async function () {
    await open(alice, false, 100_000n, 2); // secret: maxProfit 200k
    const shares = (await vault.read.lpShares([lp.account.address])) as bigint;
    await (await lpV()).write.requestWithdrawLP([shares], { value: (await vault.read.execFeeBnb()) as bigint }); // want = whole pool (5M) > free (3.8M)
    await networkHelpers.time.increase(EPOCH);
    const s = await snapshot();
    // on ee6ecdb the fill was exactly free, so reserved = 0.8 x pool - fill = 200k leaked; now the fill is
    // want/2 and only says "free is between 2.5M and 5M"
    assert.equal(s.fill, 2_500_000n);
    assert.notEqual((s.pool / 10n) * 8n - s.fill, 200_000n);
    await (await lpV()).write.claimLp([2n, lp.account.address]);
    assert.equal(await tokenBalance(lp), 2_500_000n);
    assert.equal(await vault.read.lpShares([lp.account.address]), 2_500_000n);
  });

  void it('R-2 FIXED: empty orders no longer stall LP flows; a lone close delays them by 6 epochs at most', async function () {
    await fundAgent(bob, 'bob', unitsToWei('1000000'));
    const pad = await open(bob, true, 0n, 1); // an open doesn't count
    await (await lpV()).write.requestWithdrawLP([1_000n], { value: (await vault.read.execFeeBnb()) as bigint });
    await networkHelpers.time.increase(EPOCH);
    await snapshot();

    await push(PRICE);
    await (await V(bob)).write.closePosition([pad.id]); // a close does: n = 1
    const e0 = (await vault.read.lastNavEpoch()) as bigint;
    await networkHelpers.time.increaseTo((e0 + 5n) * BigInt(EPOCH));
    await assert.rejects(vault.write.requestNavSnapshot(), (e: Error) => e.message.includes('NotEnoughActivity'));
    await networkHelpers.time.increaseTo((e0 + 6n) * BigInt(EPOCH));
    await snapshot(); // was 24 epochs on ee6ecdb
  });

  void it('R-3 RESIDUAL: a lone round trip on a quiet book is published after 6 epochs, revealing side and size', async function () {
    await networkHelpers.time.increase(EPOCH);
    const s0 = await snapshot();
    await push(PRICE);
    const { id } = await open(alice, false, 100_000n, 2); // secret: short 200k
    await networkHelpers.time.increase(61);
    await push(pct(500n)); // +5%
    await (await V(alice)).write.closePosition([id]); // n = 1 (< 3)
    await networkHelpers.time.increase(6 * EPOCH);
    const s1 = await snapshot();
    const delta = s1.pool - s0.pool; // > 0 after an up move -> short
    assert.ok(delta > 0n);
    const size = (delta * 10_000n) / 500n;
    assert.ok(size >= 200_000n && size < 200_100n, `size ${size}`);
  });

  // ---------------------------------------------------------------- fresh pass at ef4e296
  void it('N-1 FIXED: an order during a wide spread reverts publicly instead of opening liquidatable', async function () {
    await push(pct(1_490n), PRICE); // spot 14.9% above TWAP
    await assert.rejects(open(alice, true, 100_000n, 5), (e: Error) => e.message.includes('PriceDeviationTooHigh'));
    await push(pct(300n), PRICE); // 3% is still fine
    await open(alice, true, 100_000n, 5);
  });

  void it('N-2 FIXED: LP deposits below 1,000 units are refused, so none can round down to 0 shares', async function () {
    await fundAgent(bob, 'bob', 0n);
    await (await as('TestUSDT', usdt.address, bob)).write.approve([vault.address, unitsToWei('2000')]);
    const fee = (await vault.read.execFeeBnb()) as bigint;
    await assert.rejects((await V(bob)).write.requestDepositLP([unitsToWei('1')], { value: fee }));
    await assert.rejects((await V(bob)).write.requestDepositLP([unitsToWei('999')], { value: fee }));
    await (await V(bob)).write.requestDepositLP([unitsToWei('1000')], { value: fee });
  });

  void it('N-3 FIXED: a TP/SL close cannot be finalized during a spread spike; it waits until the spread narrows', async function () {
    const { id } = await open(alice, true, 100_000n, 5); // size 500k, collateral 99,500
    await setTpSl(alice, id, 1n, 1n);
    await networkHelpers.time.increase(61);
    await push(pct(1_000n)); // +10%
    await vault.write.requestTriggerCheck([id]);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([id, TRIGGER]))[2] as Hex,
    });
    const twap = pct(1_000n);
    await oracle.write.push([0n, (twap * 11_400n) / 10_000n, twap]); // hostile finalizer waits for a 14% spread
    await assert.rejects(
      (await V(bob)).write.finalizeTrigger([id, true, dec.checkSignaturesArgs.decryptionProof]),
      (e: Error) => e.message.includes('PriceDeviationTooHigh'),
    );
    await push(twap); // spread back to 0: the same proof still works
    await (await V(bob)).write.finalizeTrigger([id, true, dec.checkSignaturesArgs.decryptionProof]);
    // 99,500 + 50,000 gain - 500 close fee
    assert.equal(await tokenBalance(alice), 900_000n + 149_000n);
  });

  void it('N-6 FIXED: a trader can no longer exit through TP/SL at a lagging TWAP with a capped spread', async function () {
    const { id } = await open(alice, true, 100_000n, 5); // long 500k
    await setTpSl(alice, id, 1n, 1n); // fires on any move
    await networkHelpers.time.increase(61);
    await push(pct(-1_200n), pct(-200n)); // spot -12%, TWAP still -2%
    // on 2f556d4 the trigger exit paid back 74,000 (3% spread) where closePosition pays ~38k (full spread)
    await assert.rejects((await V(alice)).write.requestTriggerCheck([id]), (e: Error) =>
      e.message.includes('PriceDeviationTooHigh'),
    );
    await (await V(alice)).write.closePosition([id]); // the only exit pays the full spread
    assert.ok((await tokenBalance(alice)) - 900_000n < 40_000n);
  });

  void it('R-5 FIXED: an exit queue far above free liquidity still fills a fraction (8 steps down to 1/128)', async function () {
    await fundAgent(bob, 'bob', unitsToWei('2000000'));
    await open(bob, true, 1_200_000n, 3); // maxProfit 3.6M of 4M capacity -> free ~400k
    const shares = (await vault.read.lpShares([lp.account.address])) as bigint;
    await (await lpV()).write.requestWithdrawLP([shares], { value: (await vault.read.execFeeBnb()) as bigint }); // want 5M: 4 steps stopped at 625k > free -> 0
    await networkHelpers.time.increase(EPOCH);
    const hash = await vault.write.requestNavSnapshot();
    const hcu = await fhevm.computeTransactionHCU(hash);
    console.log(`      requestNavSnapshot(8-step exit) HCU=${hcu.globalHCU} depth=${hcu.maxHCUDepth}`);
    assert.ok(hcu.globalHCU < 20_000_000 && hcu.maxHCUDepth < 5_000_000);
    const dec = await fhevm.helpers.decryptPublicUint128WithSignatures({
      euint128: (await vault.read.pendingNavHandle()) as Hex,
    });
    assert.equal(dec.clearValue & ((1n << 64n) - 1n), 312_500n); // want / 16
  });

  void it('L-2 FIXED: liquidations keep working when spot and TWAP are more than 15% apart', async function () {
    const { id } = await open(alice, true, 100_000n, 5);
    await push(pct(-4_000n), pct(-2_000n)); // spot -40%, TWAP -20%: 25% gap, opens/closes revert
    await vault.write.requestLiquidationCheck([id]);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([id, 1]))[2] as Hex,
    });
    assert.equal(dec.clearValue, true);
    await vault.write.finalizeLiquidation([id, true, dec.checkSignaturesArgs.decryptionProof]);
    assert.equal((await vault.read.getPosition([id]))[3], false);
  });

  void it('L-3 FIXED: the mirror oracle keeps the source update time, so a re-pushed stale price stays stale', async function () {
    const { id } = await open(alice, true, 100_000n, 5);
    const old = BigInt(await networkHelpers.time.latest()) - 3_600n; // mainnet last updated 1h ago
    await oracle.write.pushAt([0n, PRICE, PRICE, old]);
    await networkHelpers.time.increase(61);
    await assert.rejects((await V(alice)).write.closePosition([id]), (e: Error) => e.message.includes('StalePrice'));
  });
});
