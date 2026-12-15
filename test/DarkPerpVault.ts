import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, parseEther, toFunctionSelector, type Hex } from 'viem';

const PRICE = 10n ** 22n; // 1e30-precision oracle price (AGC/BNB-scale)
const LIQ = 1; // CheckKind.Liquidation
const TRIGGER = 2; // CheckKind.Trigger
const pct = (bps: bigint) => (PRICE * (10_000n + bps)) / 10_000n;

void describe('DarkPerpVault (Dark Book)', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const [owner, lp, alice, bob, keeper] = await viem.getWalletClients();

  // Contracts (re-deployed per test)
  let agc: any, registry: any, oracle: any, cagc: any, vault: any;

  const as = async (name: string, address: Hex, wallet: any): Promise<any> =>
    viem.getContractAt(name as any, address, { client: { wallet } });

  async function pushPrice(price: bigint) {
    await oracle.write.push([0n, price, price]);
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

  async function encOrder(wallet: any, isLong: boolean, collateral: bigint, leverage: number) {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [
        { type: 'bool', value: isLong },
        { type: 'uint64', value: collateral },
        { type: 'uint8', value: leverage },
      ],
      contractAddress: vault.address,
      userAddress: wallet.account.address,
    });
    return { h: encryptedValues as unknown as Hex[], inputProof: inputProof as Hex };
  }

  async function open(wallet: any, isLong: boolean, collateral: bigint, leverage: number) {
    const { h, inputProof } = await encOrder(wallet, isLong, collateral, leverage);
    const v = await as('DarkPerpVault', vault.address, wallet);
    const hash = await v.write.openPosition([0n, h[0], h[1], h[2], inputProof]);
    const id = await vault.read.positionCount();
    return { id, hash };
  }

  async function decrypt64(handle: Hex, wallet: any, contract = vault.address) {
    return fhevm.helpers.decryptUint64({
      euint64: handle,
      contractAddress: contract,
      userAddress: wallet.account.address,
    });
  }

  async function position(id: bigint) {
    const p = await vault.read.getPosition([id]);
    return {
      trader: p[0],
      isOpen: p[3],
      hasTrigger: p[4],
      entryPrice: p[5],
      isLong: p[6] as Hex,
      size: p[7] as Hex,
      collateral: p[8] as Hex,
      maxProfit: p[9] as Hex,
    };
  }

  async function cagcBalance(wallet: any) {
    const handle = await cagc.read.confidentialBalanceOf([wallet.account.address]);
    return decrypt64(handle, wallet, cagc.address);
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
    await pushPrice(PRICE);
    // maxSize 1e9 AGC per position, 5e9 per side, min collateral 1,000 AGC
    await vault.write.addMarket(['AGCBNB', 0, 1_000_000_000n, 5_000_000_000n, 1_000n]);

    // LP seeds 5M AGC
    await fundAgent(lp, 'lp', 0n);
    const agcLp = await as('TestAGC', agc.address, lp);
    await agcLp.write.approve([vault.address, parseEther('5000000')]);
    await (await as('DarkPerpVault', vault.address, lp)).write.depositLP([parseEther('5000000')]);

    await fundAgent(alice, 'alice', parseEther('1000000'));
  });

  void it('uses whole-AGC cAGC units', async function () {
    assert.equal(await cagc.read.decimals(), 0);
    assert.equal(await cagc.read.rate(), 10n ** 18n);
    assert.equal(await cagcBalance(alice), 1_000_000n);
  });

  void it('opens an encrypted position the trader can read and nobody else can', async function () {
    const { id, hash } = await open(alice, true, 100_000n, 5);
    const p = await position(id);
    assert.equal(getAddress(p.trader), getAddress(alice.account.address));
    assert.equal(p.entryPrice, PRICE);

    assert.equal(
      await fhevm.helpers.decryptBool({
        ebool: p.isLong,
        contractAddress: vault.address,
        userAddress: alice.account.address,
      }),
      true,
    );
    assert.equal(await decrypt64(p.size, alice), 500_000n);
    assert.equal(await decrypt64(p.collateral, alice), 99_500n); // 0.10% open fee on 500k size
    assert.equal(await decrypt64(p.maxProfit, alice), 300_000n); // min(size, 3x collateral)

    await assert.rejects(decrypt64(p.size, bob)); // no ACL for outsiders

    const hcu = await fhevm.computeTransactionHCU(hash);
    console.log(`      openPosition HCU: total=${hcu.globalHCU} depth=${hcu.maxHCUDepth}`);
  });

  void it('grants opt-in view access to a chosen wallet', async function () {
    const { id } = await open(alice, false, 50_000n, 2);
    await (await as('DarkPerpVault', vault.address, alice)).write.grantViewer([id, bob.account.address]);
    const p = await position(id);
    assert.equal(
      await fhevm.helpers.decryptBool({
        ebool: p.isLong,
        contractAddress: vault.address,
        userAddress: bob.account.address,
      }),
      false,
    );
    assert.equal(await decrypt64(p.size, bob), 100_000n);
  });

  void it('closes a winning long with the right encrypted payout', async function () {
    const { id } = await open(alice, true, 100_000n, 5);
    await networkHelpers.time.increase(61);
    await pushPrice(pct(1_000n)); // +10%
    const hash = await (await as('DarkPerpVault', vault.address, alice)).write.closePosition([id]);
    // payout = 99,500 + 50,000 gain - 500 close fee (borrow fee rounds to 0 after 61s)
    assert.equal(await cagcBalance(alice), 900_000n + 149_000n);
    assert.equal((await position(id)).isOpen, false);
    const hcu = await fhevm.computeTransactionHCU(hash);
    console.log(`      closePosition HCU: total=${hcu.globalHCU} depth=${hcu.maxHCUDepth}`);
  });

  void it('caps profit at maxProfit and charges borrow fees over time', async function () {
    const { id } = await open(alice, false, 100_000n, 5); // short 500k, maxProfit 300k
    await networkHelpers.time.increase(86_400);
    await pushPrice(pct(-9_000n)); // -90%: raw gain 450k, capped at 300k
    await (await as('DarkPerpVault', vault.address, alice)).write.closePosition([id]);
    // 99,500 + 300,000 - 500 borrow (0.10% of 500k for 1 day) - 500 close fee
    assert.equal(await cagcBalance(alice), 900_000n + 398_500n);
  });

  void it('turns an invalid order into an empty, fully refundable position without reverting', async function () {
    const { id } = await open(alice, true, 100_000n, 9); // leverage 9 > 5
    const p = await position(id);
    assert.equal(await decrypt64(p.size, alice), 0n);
    assert.equal(await decrypt64(p.collateral, alice), 100_000n);
    await networkHelpers.time.increase(61);
    await pushPrice(PRICE);
    await (await as('DarkPerpVault', vault.address, alice)).write.closePosition([id]);
    assert.equal(await cagcBalance(alice), 1_000_000n);
  });

  void it('rejects orders above the LP liquidity cap', async function () {
    await (await as('TestAGC', agc.address, alice)).write.approve([cagc.address, parseEther('5000000')]);
    await (await as('ConfidentialAGC', cagc.address, alice)).write.wrap([alice.account.address, parseEther('5000000')]);
    // 5M AGC pool -> 4M capacity. 2M collateral x 3 = 6M max profit -> rejected
    const { id } = await open(alice, true, 2_000_000n, 3);
    assert.equal(await decrypt64((await position(id)).size, alice), 0n);
  });

  void it('liquidates through a 1-bit public decryption verified on-chain', async function () {
    await fundAgent(keeper, 'keeper', 0n);
    const { id } = await open(alice, true, 100_000n, 5);
    const v = await as('DarkPerpVault', vault.address, keeper);

    // Healthy: the bit decrypts to false and the position stays open
    await v.write.requestLiquidationCheck([id]);
    let check = await vault.read.getPendingCheck([id, LIQ]);
    let dec = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: check[2] as Hex });
    assert.equal(dec.clearValue, false);
    await v.write.finalizeLiquidation([id, false, dec.checkSignaturesArgs.decryptionProof]);
    assert.equal((await position(id)).isOpen, true);

    // -19%: equity 99,500 - 95,000 = 4,500 <= 25,000 maintenance
    await pushPrice(pct(-1_900n));
    await v.write.requestLiquidationCheck([id]);
    check = await vault.read.getPendingCheck([id, LIQ]);
    dec = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: check[2] as Hex });
    assert.equal(dec.clearValue, true);

    // A forged result is rejected by the KMS signature check
    await assert.rejects(v.write.finalizeLiquidation([id, false, dec.checkSignaturesArgs.decryptionProof]));

    await v.write.finalizeLiquidation([id, true, dec.checkSignaturesArgs.decryptionProof]);
    assert.equal((await position(id)).isOpen, false);
    // reward = 5% of collateral (99,500) = 4,975
    assert.equal(await cagcBalance(keeper), 4_975n);
  });

  async function setTpSl(id: bigint, tp: bigint, sl: bigint) {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [
        { type: 'uint64', value: tp },
        { type: 'uint64', value: sl },
      ],
      contractAddress: vault.address,
      userAddress: alice.account.address,
    });
    await (
      await as('DarkPerpVault', vault.address, alice)
    ).write.setTpSl([id, encryptedValues[0] as Hex, encryptedValues[1] as Hex, inputProof as Hex]);
  }

  async function addCollateral(id: bigint, amount: bigint) {
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [{ type: 'uint64', value: amount }],
      contractAddress: vault.address,
      userAddress: alice.account.address,
    });
    return (await as('DarkPerpVault', vault.address, alice)).write.addCollateral([
      id,
      encryptedValues[0] as Hex,
      inputProof as Hex,
    ]);
  }

  // viem shows the decoded error name when the ABI has it, otherwise the raw selector
  const reverts = (sig: string) => (err: Error) =>
    err.message.includes(sig) || err.message.includes(toFunctionSelector(sig));

  void it('does not let anyone reset a pending liquidation check', async function () {
    const { id } = await open(alice, true, 100_000n, 5);
    await pushPrice(pct(-1_900n));
    await vault.write.requestLiquidationCheck([id]);
    // Neither the trader nor a third party can overwrite the keeper's pending check
    await assert.rejects(
      (await as('DarkPerpVault', vault.address, alice)).write.requestLiquidationCheck([id]),
      reverts('CheckAlreadyPending()'),
    );
    await assert.rejects(vault.write.requestLiquidationCheck([id]), reverts('CheckAlreadyPending()'));
    // A TP/SL check uses its own slot and does not displace it
    await setTpSl(id, 50_000n, 30_000n);
    await networkHelpers.time.increase(61); // TP/SL checks respect MIN_HOLD
    await vault.write.requestTriggerCheck([id]);
    const check = await vault.read.getPendingCheck([id, LIQ]);
    assert.equal(check[3], true);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: check[2] as Hex });
    await vault.write.finalizeLiquidation([id, true, dec.checkSignaturesArgs.decryptionProof]);
    assert.equal((await position(id)).isOpen, false);
  });

  void it('blocks collateral top-ups (even 0) while a liquidation check is pending', async function () {
    const { id } = await open(alice, true, 100_000n, 5);
    await pushPrice(pct(-1_900n));
    await vault.write.requestLiquidationCheck([id]);
    await assert.rejects(addCollateral(id, 0n), reverts('LiquidationCheckPending()'));
    await assert.rejects(addCollateral(id, 50_000n), reverts('LiquidationCheckPending()'));
    const check = await vault.read.getPendingCheck([id, LIQ]);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: check[2] as Hex });
    await vault.write.finalizeLiquidation([id, true, dec.checkSignaturesArgs.decryptionProof]);
    assert.equal((await position(id)).isOpen, false);
  });

  void it('lets the trader top up before a check, which then reads the new collateral', async function () {
    const { id } = await open(alice, true, 100_000n, 5);
    await pushPrice(pct(-1_900n));
    await addCollateral(id, 50_000n); // equity 149,500 - 95,000 = 54,500 > 25,000
    await vault.write.requestLiquidationCheck([id]);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([id, LIQ]))[2] as Hex,
    });
    assert.equal(dec.clearValue, false);
  });

  void it('expires an unfinalized check so a new one can be requested', async function () {
    const { id } = await open(alice, true, 100_000n, 5);
    await vault.write.requestLiquidationCheck([id]);
    await networkHelpers.time.increase(601);
    await pushPrice(pct(-1_900n));
    await vault.write.requestLiquidationCheck([id]);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([id, LIQ]))[2] as Hex,
    });
    assert.equal(dec.clearValue, true);
  });

  void it('changing TP/SL cancels only the pending TP/SL check', async function () {
    const { id } = await open(alice, false, 100_000n, 2);
    await setTpSl(id, 50_000n, 30_000n);
    await networkHelpers.time.increase(61);
    await pushPrice(pct(-600n));
    await vault.write.requestTriggerCheck([id]);
    const dec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([id, TRIGGER]))[2] as Hex,
    });
    await setTpSl(id, 80_000n, 30_000n); // trader moves TP to 8%
    await assert.rejects(
      vault.write.finalizeTrigger([id, true, dec.checkSignaturesArgs.decryptionProof]),
      reverts('CheckInvalidated()'),
    );
    assert.equal((await position(id)).isOpen, true);
  });

  void it('executes an encrypted take-profit on a short without revealing the side', async function () {
    const { id } = await open(alice, false, 100_000n, 2); // short 200k
    await networkHelpers.time.increase(61);
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [
        { type: 'uint64', value: 50_000n }, // TP: 5% favourable move
        { type: 'uint64', value: 30_000n }, // SL: 3% adverse move
      ],
      contractAddress: vault.address,
      userAddress: alice.account.address,
    });
    await (
      await as('DarkPerpVault', vault.address, alice)
    ).write.setTpSl([id, encryptedValues[0] as Hex, encryptedValues[1] as Hex, inputProof as Hex]);

    // +2%: adverse but below SL -> not triggered
    await pushPrice(pct(200n));
    await vault.write.requestTriggerCheck([id]);
    let dec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([id, TRIGGER]))[2] as Hex,
    });
    assert.equal(dec.clearValue, false);
    await vault.write.finalizeTrigger([id, false, dec.checkSignaturesArgs.decryptionProof]);

    // -6%: favourable 6% >= TP 5% -> close
    await pushPrice(pct(-600n));
    await vault.write.requestTriggerCheck([id]);
    dec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([id, TRIGGER]))[2] as Hex,
    });
    assert.equal(dec.clearValue, true);
    await vault.write.finalizeTrigger([id, true, dec.checkSignaturesArgs.decryptionProof]);
    assert.equal((await position(id)).isOpen, false);
    // collateral 99,800 + 12,000 gain - 200 close fee
    assert.equal(await cagcBalance(alice), 900_000n + 111_600n);
  });

  void it('publishes an aggregate NAV and pays LP withdrawals from the protected exit budget', async function () {
    await open(alice, true, 100_000n, 5); // reserves 300k
    await vault.write.requestNavSnapshot();
    const handle = (await vault.read.pendingNavHandle()) as Hex;
    const dec = await fhevm.helpers.decryptPublicUint128WithSignatures({ euint128: handle });
    await vault.write.finalizeNavSnapshot([dec.clearValue, dec.checkSignaturesArgs.decryptionProof]);

    assert.equal(await vault.read.lastNav(), 5_000_000n);
    assert.equal(await vault.read.lastFreeLiquidity(), 4_000_000n - 300_000n);
    assert.equal(await vault.read.lpExitBudget(), 1_850_000n);

    await networkHelpers.time.increase(3_601);
    const v = await as('DarkPerpVault', vault.address, lp);
    await assert.rejects(v.write.withdrawLP([2_000_000n])); // above exit budget
    await v.write.withdrawLP([1_000_000n]);
    assert.equal(await cagcBalance(lp), 1_000_000n);
    assert.equal(await vault.read.lastNav(), 4_000_000n);
  });

  void it('rejects a NAV proof once the state has moved on', async function () {
    await vault.write.requestNavSnapshot();
    const dec = await fhevm.helpers.decryptPublicUint128WithSignatures({
      euint128: (await vault.read.pendingNavHandle()) as Hex,
    });
    await open(alice, true, 10_000n, 1);
    await assert.rejects(vault.write.finalizeNavSnapshot([dec.clearValue, dec.checkSignaturesArgs.decryptionProof]));
  });

  void it('keeps the book agent-only', async function () {
    const { h, inputProof } = await encOrder(bob, true, 10_000n, 1);
    await assert.rejects(
      (await as('DarkPerpVault', vault.address, bob)).write.openPosition([0n, h[0], h[1], h[2], inputProof]),
      (err: Error) => err.message.includes(toFunctionSelector('NotAgent()')),
    );
  });

  void it('burns 95% of fees and pays 5% to the fee recipient', async function () {
    const { id } = await open(alice, true, 100_000n, 5); // 500 open fee
    await networkHelpers.time.increase(61);
    await pushPrice(PRICE);
    await (await as('DarkPerpVault', vault.address, alice)).write.closePosition([id]); // 500 close fee
    await assert.rejects(vault.write.flushFees()); // batched: at most one flush per day
    await networkHelpers.time.increase(86_400);
    await vault.write.flushFees();
    assert.equal(await cagcBalance(owner), 50n); // 5% of 1,000
  });
});
