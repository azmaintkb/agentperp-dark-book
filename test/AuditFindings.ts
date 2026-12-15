// Reproductions for the 2026-12-15 independent review of DarkPerpVault.
// Every test here PASSES against commit 8426d39: each one demonstrates a finding (see AUDIT-2026-12-15.md).
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { network } from 'hardhat';
import { parseEther, type Hex } from 'viem';

const PRICE = 10n ** 22n;
const TRIGGER = 2;
const pct = (bps: bigint) => (PRICE * (10_000n + bps)) / 10_000n;

void describe('Audit findings (reproductions)', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const [owner, lp, alice, bob, keeper] = await viem.getWalletClients();

  let agc: any, registry: any, oracle: any, cagc: any, vault: any;

  const as = async (name: string, address: Hex, wallet: any): Promise<any> =>
    viem.getContractAt(name as any, address, { client: { wallet } });
  const V = (wallet: any) => as('DarkPerpVault', vault.address, wallet);

  async function push(spot: bigint, twap = spot) {
    await oracle.write.push([0n, spot, twap]);
  }

  async function fundAgent(wallet: any, handle: string, wrapAgc: bigint) {
    await (await as('TestAgentRegistry', registry.address, wallet)).write.register([handle]);
    const agcW = await as('TestAGC', agc.address, wallet);
    await agcW.write.faucet();
    if (wrapAgc > 0n) {
      await agcW.write.approve([cagc.address, wrapAgc]);
      const cagcW = await as('ConfidentialAGC', cagc.address, wallet);
      await cagcW.write.wrap([wallet.account.address, wrapAgc]);
      await cagcW.write.setOperator([vault.address, 2n ** 47n]);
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
    const hash = await (await V(wallet)).write.openPosition([marketId, h[0], h[1], h[2], inputProof as Hex]);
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
    await (await V(wallet)).write.setTpSl([id, encryptedValues[0] as Hex, encryptedValues[1] as Hex, inputProof as Hex]);
  }

  const decrypt64 = (handle: Hex, wallet: any, contract = vault.address) =>
    fhevm.helpers.decryptUint64({ euint64: handle, contractAddress: contract, userAddress: wallet.account.address });
  const sizeOf = async (id: bigint, wallet: any) => decrypt64((await vault.read.getPosition([id]))[7] as Hex, wallet);
  const cagcBalance = async (wallet: any) =>
    decrypt64(await cagc.read.confidentialBalanceOf([wallet.account.address]), wallet, cagc.address);

  /** Anyone: request + publicly decrypt + finalize a NAV snapshot. Returns (pool, free). */
  async function snapshot() {
    await vault.write.requestNavSnapshot();
    const dec = await fhevm.helpers.decryptPublicUint128WithSignatures({
      euint128: (await vault.read.pendingNavHandle()) as Hex,
    });
    await vault.write.finalizeNavSnapshot([dec.clearValue, dec.checkSignaturesArgs.decryptionProof]);
    return { pool: dec.clearValue >> 64n, free: dec.clearValue & ((1n << 64n) - 1n) };
  }

  beforeEach(async function () {
    agc = await viem.deployContract('TestAGC');
    registry = await viem.deployContract('TestAgentRegistry');
    oracle = await viem.deployContract('MirrorPriceOracle', [owner.account.address]);
    cagc = await viem.deployContract('ConfidentialAGC', [agc.address]);
    vault = await viem.deployContract('DarkPerpVault', [
      cagc.address,
      registry.address,
      oracle.address,
      owner.account.address,
      owner.account.address,
    ]);
    await oracle.write.setReporter([owner.account.address, true]);
    await push(PRICE);
    await vault.write.addMarket(['AGCBNB', 0, 1_000_000_000n, 5_000_000_000n, 1_000n]);
    await fundAgent(lp, 'lp', 0n);
    await (await as('TestAGC', agc.address, lp)).write.approve([vault.address, parseEther('5000000')]);
    await (await V(lp)).write.depositLP([parseEther('5000000')]);
    await fundAgent(alice, 'alice', parseEther('1000000'));
  });

  // ---------------------------------------------------------------- H-1
  void it('H-1: anyone can overwrite a pending NAV request, so NAV never finalizes and LP exits freeze', async function () {
    await snapshot(); // fresh NAV at t0
    await networkHelpers.time.increase(3_601);

    // keeper requests and fetches the KMS proof
    await (await V(keeper)).write.requestNavSnapshot();
    const keeperHandle = (await vault.read.pendingNavHandle()) as Hex;
    const dec = await fhevm.helpers.decryptPublicUint128WithSignatures({ euint128: keeperHandle });

    // bob is not an agent and has no stake; one cheap call replaces the pending handle (new block -> new handle)
    await (await V(bob)).write.requestNavSnapshot();
    assert.notEqual(await vault.read.pendingNavHandle(), keeperHandle);
    await assert.rejects((await V(keeper)).write.finalizeNavSnapshot([dec.clearValue, dec.checkSignaturesArgs.decryptionProof]));

    // repeated every time the keeper requests: after NAV_MAX_AGE every LP withdrawal (and deposit) reverts
    await networkHelpers.time.increase(2 * 3_600);
    await assert.rejects((await V(lp)).write.withdrawLP([1_000n]), (e: Error) => e.message.includes('NavTooOld'));
  });

  void it('H-1b: any agent can also invalidate a pending NAV with a free 0-collateral open', async function () {
    await vault.write.requestNavSnapshot();
    const dec = await fhevm.helpers.decryptPublicUint128WithSignatures({
      euint128: (await vault.read.pendingNavHandle()) as Hex,
    });
    const { id } = await open(alice, true, 0n, 1); // rejected order: no fee, bumps stateNonce
    assert.equal(await sizeOf(id, alice), 0n);
    await assert.rejects(vault.write.finalizeNavSnapshot([dec.clearValue, dec.checkSignaturesArgs.decryptionProof]));
  });

  // ---------------------------------------------------------------- H-2
  void it('H-2: open long at the lagging TWAP while spot is already 10% higher, close after TWAP catches up', async function () {
    await push(pct(1_000n), PRICE); // spot +10%, TWAP not yet: deviation 10% < 15% allowed
    const { id } = await open(alice, true, 100_000n, 5); // entry = TWAP = PRICE
    await networkHelpers.time.increase(61);
    await push(pct(1_000n)); // TWAP converges to the spot that was already public at open
    await (await V(alice)).write.closePosition([id]);
    // +49,000 AGC (49% of collateral) with no price risk taken: LPs pay it
    assert.equal(await cagcBalance(alice), 900_000n + 149_000n);
  });

  // ---------------------------------------------------------------- H-3
  void it('H-3: NAV snapshots around single trades reveal size and SIDE of a position to anyone', async function () {
    const s0 = await snapshot();
    const { id } = await open(alice, false, 100_000n, 2); // secret: short, size 200k
    const s1 = await snapshot();
    // reserved grew by maxProfit = min(size, 3*collateral) -> size for leverage <= 3
    const inferredMaxProfit = s0.free - s1.free;
    assert.equal(inferredMaxProfit, 200_000n);

    await networkHelpers.time.increase(61);
    await push(pct(500n)); // price +5%
    await (await V(alice)).write.closePosition([id]);
    const s2 = await snapshot();
    const poolDelta = s2.pool - s1.pool; // = loss + borrow - gain of the closed position
    // price went UP and the pool GAINED -> the trader was SHORT; |delta| / 5% -> size
    assert.ok(poolDelta > 0n);
    const inferredSize = (poolDelta * 10_000n) / 500n;
    assert.ok(inferredSize >= 200_000n && inferredSize < 200_100n); // borrow fee adds a few units
  });

  // ---------------------------------------------------------------- M-1
  void it('M-1: TP/SL path skips MIN_HOLD (open -> oracle move -> close in seconds)', async function () {
    const { id } = await open(alice, true, 100_000n, 5);
    const openedAt = (await vault.read.getPosition([id]))[2] as bigint;
    await setTpSl(alice, id, 1n, 1n); // trigger on any move
    await push(pct(300n)); // oracle update the agent saw coming
    await (await V(alice)).write.requestTriggerCheck([id]);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([id, TRIGGER]))[2] as Hex,
    });
    await (await V(alice)).write.finalizeTrigger([id, true, dec.checkSignaturesArgs.decryptionProof]);
    const now = BigInt(await networkHelpers.time.latest());
    assert.ok(now - openedAt < 60n, `closed after ${now - openedAt}s`);
    assert.equal((await vault.read.getPosition([id]))[3], false);
  });

  void it('M-2: a trigger check locks the exit price for 10 minutes (free look-back option)', async function () {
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
    assert.ok((await cagcBalance(alice)) > 900_000n + 148_000n); // paid as if still +10%
  });

  // ---------------------------------------------------------------- M-3
  void it('M-3: flushing fees right after one open tells the fee recipient the position size', async function () {
    await open(alice, true, 100_000n, 5); // size 500k -> fee 500
    await (await V(owner)).write.flushFees(); // anyone can flush, at any time
    const ownerCut = await cagcBalance(owner);
    assert.equal(ownerCut, 25n);
    // invert: fee - floor(0.95 fee) = 25 -> fee in [~481, 519] -> size in [~481k, 519k]
    const fees = [...Array(1000).keys()].map(BigInt).filter((f) => f - (f * 9_500n) / 10_000n === ownerCut);
    assert.ok(fees.includes(500n) && fees.length < 50);
  });

  // ---------------------------------------------------------------- M-4
  void it('M-4: a trader with a known losing position deposits LP first and recovers part of the loss', async function () {
    const { id } = await open(alice, true, 100_000n, 5); // size 500k
    await snapshot();
    await push(pct(-1_500n), pct(-1_500n)); // -15%: unrealized loss 75k, invisible to the realized NAV
    // deposit 5M AGC at the realized NAV that ignores the 75k Alice is about to lose
    await (await as('TestAGC', agc.address, alice)).write.approve([vault.address, parseEther('5000000')]);
    await (await V(alice)).write.depositLP([parseEther('5000000')]);
    await networkHelpers.time.increase(61);
    await (await V(alice)).write.closePosition([id]);
    await snapshot();
    const shares = (await vault.read.lpShares([alice.account.address])) as bigint;
    const value = (shares * ((await vault.read.lastNav()) as bigint)) / ((await vault.read.totalLpShares()) as bigint);
    // ~half the 75k loss comes straight back to her through her new LP shares
    assert.ok(value - 5_000_000n > 37_000n, `recovered ${value - 5_000_000n}`);
  });

  // ---------------------------------------------------------------- M-5
  void it('M-5: probing the encrypted OI cap reveals which side another trader is on', async function () {
    // market 1: per-side OI cap 1M
    await vault.write.addMarket(['TIGHT', 0, 1_000_000n, 1_000_000n, 1_000n]);
    await open(alice, true, 200_000n, 3, 1n); // secret: long 600k
    await fundAgent(bob, 'bob', parseEther('1000000'));
    const probeLong = await open(bob, true, 100_000n, 5, 1n); // long 500k
    const probeShort = await open(bob, false, 100_000n, 5, 1n); // short 500k
    // bob decrypts his own probes: long rejected (OI > 500k on the long side), short accepted
    assert.equal(await sizeOf(probeLong.id, bob), 0n);
    assert.equal(await sizeOf(probeShort.id, bob), 500_000n);
  });

  // ---------------------------------------------------------------- HCU
  void it('HCU of every FHE entry point stays under 20M / 5M depth', async function () {
    const report: Record<string, { globalHCU: number; maxHCUDepth: number }> = {};
    const m = async (name: string, hash: Hex) => (report[name] = (await fhevm.computeTransactionHCU(hash)) as any);
    const { id, hash } = await open(alice, true, 100_000n, 5);
    await m('openPosition', hash);
    const enc = await fhevm.client.encryptValues({
      values: [{ type: 'uint64', value: 1n }],
      contractAddress: vault.address,
      userAddress: alice.account.address,
    });
    await m('addCollateral', await (await V(alice)).write.addCollateral([id, enc.encryptedValues[0] as Hex, enc.inputProof as Hex]));
    await setTpSl(alice, id, 50_000n, 50_000n);
    await m('requestLiquidationCheck', await vault.write.requestLiquidationCheck([id]));
    await m('requestTriggerCheck', await vault.write.requestTriggerCheck([id]));
    await m('requestNavSnapshot', await vault.write.requestNavSnapshot());
    await m('flushFees', await vault.write.flushFees());
    await push(pct(-1_900n));
    await networkHelpers.time.increase(601);
    await vault.write.requestLiquidationCheck([id]);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: (await vault.read.getPendingCheck([id, 1]))[2] as Hex });
    await m('finalizeLiquidation', await vault.write.finalizeLiquidation([id, true, dec.checkSignaturesArgs.decryptionProof]));
    const t = await open(alice, true, 100_000n, 5);
    await setTpSl(alice, t.id, 1n, 1n);
    await push(pct(-1_800n));
    await vault.write.requestTriggerCheck([t.id]);
    const d2 = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: (await vault.read.getPendingCheck([t.id, 2]))[2] as Hex });
    await m('finalizeTrigger(settle)', await vault.write.finalizeTrigger([t.id, true, d2.checkSignaturesArgs.decryptionProof]));
    for (const [k, v] of Object.entries(report)) {
      console.log(`      ${k.padEnd(26)} HCU=${v.globalHCU} depth=${v.maxHCUDepth}`);
      assert.ok(v.globalHCU < 20_000_000 && v.maxHCUDepth < 5_000_000);
    }
  });
});
