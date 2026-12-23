import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, parseEther, parseUnits, toFunctionSelector, type Hex } from 'viem';

const PRICE = 10n ** 22n; // 1e30-precision oracle price
// Amounts below are cUSDT units (6 decimals); the public test USDT has 18, so 1 unit = 1e12 wei.
const unitsToWei = (units: string) => parseUnits(units, 12);
const LIQ = 1; // CheckKind.Liquidation
const TRIGGER = 2; // CheckKind.Trigger
const pct = (bps: bigint) => (PRICE * (10_000n + bps)) / 10_000n;

void describe('DarkPerpVault (Dark Book)', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const [owner, lp, alice, bob, keeper] = await viem.getWalletClients();

  // Contracts (re-deployed per test)
  let usdt: any, registry: any, oracle: any, cusdt: any, vault: any;

  const as = async (name: string, address: Hex, wallet: any): Promise<any> =>
    viem.getContractAt(name as any, address, { client: { wallet } });

  async function pushPrice(price: bigint) {
    await oracle.write.push([0n, price, price]);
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
    const fee = (await vault.read.execFeeBnb()) as bigint;
    const hash = await v.write.openPosition([0n, h[0], h[1], h[2], inputProof], { value: fee });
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

  /** Request, publicly decrypt and finalize an epoch NAV snapshot. Returns (pool, withdrawal fill). */
  async function publishNav() {
    await vault.write.requestNavSnapshot();
    const dec = await fhevm.helpers.decryptPublicUint128WithSignatures({
      euint128: (await vault.read.pendingNavHandle()) as Hex,
    });
    await vault.write.finalizeNavSnapshot([dec.clearValue, dec.checkSignaturesArgs.decryptionProof]);
    return { pool: dec.clearValue >> 64n, fill: dec.clearValue & ((1n << 64n) - 1n) };
  }

  const EPOCH = 3_600;
  const lpVault = () => as('DarkPerpVault', vault.address, lp);

  async function tokenBalance(wallet: any) {
    const handle = await cusdt.read.confidentialBalanceOf([wallet.account.address]);
    return decrypt64(handle, wallet, cusdt.address);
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
    await pushPrice(PRICE);
    // maxSize 1e9 units per position, 5e9 per side, min collateral 1,000 units
    await vault.write.addMarket(['AGCBNB', 0, 1_000_000_000n, 5_000_000_000n, 1_000n]);

    // LP seeds 5M units: queued deposit, settled at the first epoch NAV
    await fundAgent(lp, 'lp', 0n);
    const usdtLp = await as('TestUSDT', usdt.address, lp);
    await usdtLp.write.approve([vault.address, unitsToWei('5000000')]);
    await (
      await lpVault()
    ).write.requestDepositLP([unitsToWei('5000000')], {
      value: (await vault.read.execFeeBnb()) as bigint,
    });
    await publishNav();
    await (await lpVault()).write.claimLp([1n, lp.account.address]);

    await fundAgent(alice, 'alice', unitsToWei('1000000'));
  });

  void it('uses 6-decimal cUSDT units over 18-decimal USDT', async function () {
    assert.equal(await cusdt.read.decimals(), 6);
    assert.equal(await cusdt.read.rate(), 10n ** 12n);
    assert.equal(await tokenBalance(alice), 1_000_000n);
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
    assert.equal(await tokenBalance(alice), 900_000n + 149_000n);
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
    assert.equal(await tokenBalance(alice), 900_000n + 398_500n);
  });

  void it('turns an invalid order into an empty, fully refundable position without reverting', async function () {
    const { id } = await open(alice, true, 100_000n, 9); // leverage 9 > 5
    const p = await position(id);
    assert.equal(await decrypt64(p.size, alice), 0n);
    assert.equal(await decrypt64(p.collateral, alice), 100_000n);
    await networkHelpers.time.increase(61);
    await pushPrice(PRICE);
    await (await as('DarkPerpVault', vault.address, alice)).write.closePosition([id]);
    assert.equal(await tokenBalance(alice), 1_000_000n);
  });

  void it('rejects orders above the LP liquidity cap', async function () {
    await (await as('TestUSDT', usdt.address, alice)).write.approve([cusdt.address, unitsToWei('5000000')]);
    await (
      await as('ConfidentialUSDT', cusdt.address, alice)
    ).write.wrap([alice.account.address, unitsToWei('5000000')]);
    // 5M-unit pool -> 4M capacity. 2M collateral x 3 = 6M max profit -> rejected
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
    // reward = flat 5% of the market's public min collateral (1,000) = 50, so it says nothing about the position
    assert.equal(await tokenBalance(keeper), 50n);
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
    assert.equal(await tokenBalance(alice), 900_000n + 111_600n);
  });

  void it('settles queued LP deposits and withdrawals together at the next epoch NAV', async function () {
    assert.equal(await vault.read.lpShares([lp.account.address]), 5_000_000n);
    await open(alice, true, 100_000n, 5); // reserves 300k
    const fee = (await vault.read.execFeeBnb()) as bigint;
    await (await lpVault()).write.requestWithdrawLP([1_000_000n], { value: fee }); // shares locked now, paid at the next NAV
    assert.equal(await vault.read.lpShares([lp.account.address]), 4_000_000n);
    await fundAgent(bob, 'bob', 0n);
    await (await as('TestUSDT', usdt.address, bob)).write.approve([vault.address, unitsToWei('2000000')]);
    await (
      await as('DarkPerpVault', vault.address, bob)
    ).write.requestDepositLP([unitsToWei('2000000')], {
      value: fee,
    });

    await assert.rejects(vault.write.requestNavSnapshot(), (e: Error) => e.message.includes('EpochNotOver'));
    await networkHelpers.time.increase(24 * EPOCH); // a lone trade is only snapshotted after the quiet window
    const { pool, fill } = await publishNav();
    assert.equal(pool, 5_000_000n);
    assert.equal(fill, 1_000_000n);

    await assert.rejects((await lpVault()).write.claimLp([3n, lp.account.address])); // not settled
    await (await lpVault()).write.claimLp([2n, lp.account.address]);
    await (await lpVault()).write.claimLp([2n, bob.account.address]); // anyone can claim; proceeds go to bob
    assert.equal(await tokenBalance(lp), 1_000_000n);
    assert.equal(await vault.read.lpShares([lp.account.address]), 4_000_000n);
    assert.equal(await vault.read.lpShares([bob.account.address]), 2_000_000n);
    assert.equal(await vault.read.totalLpShares(), 6_000_000n);
    assert.equal(await vault.read.lastNav(), 6_000_000n);
    await assert.rejects((await lpVault()).write.claimLp([2n, lp.account.address])); // nothing left
  });

  void it('fills LP withdrawals in coarse steps when free liquidity is short, keeping positions covered', async function () {
    await open(alice, true, 100_000n, 5); // reserves 300k of max profit
    await (
      await lpVault()
    ).write.requestWithdrawLP([5_000_000n], {
      value: (await vault.read.execFeeBnb()) as bigint,
    }); // everything
    await networkHelpers.time.increase(EPOCH);
    const { fill } = await publishNav();
    assert.equal(fill, 2_500_000n); // free = 3.7M < 5M wanted -> the 50% step
    await (await lpVault()).write.claimLp([2n, lp.account.address]);
    assert.equal(await tokenBalance(lp), 2_500_000n);
    assert.equal(await vault.read.lpShares([lp.account.address]), 2_500_000n); // unfilled shares come back
    assert.equal(await vault.read.lastNav(), 2_500_000n); // still above the 300k reserved for alice
  });

  void it('lets an LP cancel requests in the batch that is still open', async function () {
    await fundAgent(bob, 'bob', 0n);
    await (await as('TestUSDT', usdt.address, bob)).write.approve([vault.address, unitsToWei('2000000')]);
    const vBob = await as('DarkPerpVault', vault.address, bob);
    const fee = (await vault.read.execFeeBnb()) as bigint;
    await vBob.write.requestDepositLP([unitsToWei('2000000')], { value: fee });
    await (await lpVault()).write.requestWithdrawLP([1_000_000n], { value: fee });
    await vBob.write.cancelLpRequests();
    await (await lpVault()).write.cancelLpRequests();
    assert.equal(await tokenBalance(bob), 2_000_000n); // deposit returned as cUSDT
    assert.equal(await vault.read.lpShares([lp.account.address]), 5_000_000n);
    await assert.rejects(vBob.write.cancelLpRequests()); // nothing left
    await networkHelpers.time.increase(EPOCH);
    await publishNav();
    assert.equal(await vault.read.lastNav(), 5_000_000n);
    assert.equal(await vault.read.totalLpShares(), 5_000_000n);
  });

  void it('publishes NAV once per epoch and never around a lone close', async function () {
    const ids = [
      (await open(alice, true, 10_000n, 1)).id,
      (await open(alice, false, 20_000n, 2)).id,
      (await open(alice, true, 30_000n, 3)).id,
    ];
    await networkHelpers.time.increase(EPOCH);
    await pushPrice(PRICE);
    const v = await as('DarkPerpVault', vault.address, alice);
    await v.write.closePosition([ids[0]]);
    await assert.rejects(vault.write.requestNavSnapshot(), (e: Error) => e.message.includes('NotEnoughActivity'));
    await v.write.closePosition([ids[1]]);
    await v.write.closePosition([ids[2]]);
    await publishNav(); // three closes mixed into one pool change
    await assert.rejects(vault.write.requestNavSnapshot(), (e: Error) => e.message.includes('EpochNotOver'));
    await networkHelpers.time.increase(EPOCH);
    await pushPrice(PRICE);
    await open(alice, true, 10_000n, 1); // opens don't move the pool, so they don't hold a snapshot back
    await publishNav();
  });

  void it('reopens an expired NAV request with the same handle instead of snapshotting again', async function () {
    await (
      await lpVault()
    ).write.requestWithdrawLP([1_000_000n], {
      value: (await vault.read.execFeeBnb()) as bigint,
    });
    await networkHelpers.time.increase(EPOCH);
    await vault.write.requestNavSnapshot();
    const handle = (await vault.read.pendingNavHandle()) as Hex;
    const stale = await fhevm.helpers.decryptPublicUint128WithSignatures({ euint128: handle });
    await assert.rejects(vault.write.requestNavSnapshot()); // proof window still open
    await networkHelpers.time.increase(601);
    await assert.rejects(
      vault.write.finalizeNavSnapshot([stale.clearValue, stale.checkSignaturesArgs.decryptionProof]),
    );
    await vault.write.requestNavSnapshot(); // reopens the window, same handle: no second value in this epoch
    assert.equal(await vault.read.pendingNavHandle(), handle);
    await vault.write.finalizeNavSnapshot([stale.clearValue, stale.checkSignaturesArgs.decryptionProof]);
    assert.equal(stale.clearValue >> 64n, 5_000_000n);
    assert.equal(stale.clearValue & ((1n << 64n) - 1n), 1_000_000n);
    await (await lpVault()).write.claimLp([2n, lp.account.address]);
    assert.equal(await tokenBalance(lp), 1_000_000n);
    assert.equal(await vault.read.lastNav(), 4_000_000n);
  });

  void it('escrows flat BNB execution fees to self-fund keepers (liq, TP/SL, NAV) and deter empty-order spam', async function () {
    const pc = await viem.getPublicClient();
    const fee = (await vault.read.execFeeBnb()) as bigint;
    assert.equal(fee, parseEther('0.0003'));

    // Wrong msg.value reverts publicly
    const bad = await encOrder(alice, true, 10_000n, 1);
    await assert.rejects(
      (await as('DarkPerpVault', vault.address, alice)).write.openPosition([
        0n,
        bad.h[0],
        bad.h[1],
        bad.h[2],
        bad.inputProof,
      ]),
    );
    await assert.rejects(vault.write.setExecFee([parseEther('0.011')])); // > MAX_EXEC_FEE_BNB

    // 1. Empty order still escrows execFee; manual close refunds 50% and routes 50% to the NAV batch keeperFee
    const empty = await open(alice, true, 0n, 1);
    assert.equal(await pc.getBalance({ address: vault.address }), fee);
    await networkHelpers.time.increase(61);
    await pushPrice(PRICE);
    await (await as('DarkPerpVault', vault.address, alice)).write.closePosition([empty.id]);
    const half = fee - fee / 2n;
    assert.equal((await vault.read.lpBatch([2n])).keeperFee, half);
    assert.equal(await pc.getBalance({ address: vault.address }), half);

    // 2. Liquidation pays 100% of position's execFee in BNB directly to the liquidating keeper
    const liqPos = await open(alice, true, 100_000n, 5);
    await pushPrice(pct(-1_900n));
    const vKeeper = await as('DarkPerpVault', vault.address, keeper);
    await vKeeper.write.requestLiquidationCheck([liqPos.id]);
    const liqDec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([liqPos.id, LIQ]))[2] as Hex,
    });
    const kBeforeLiq = await pc.getBalance({ address: keeper.account.address });
    const liqTx = await vKeeper.write.finalizeLiquidation([
      liqPos.id,
      true,
      liqDec.checkSignaturesArgs.decryptionProof,
    ]);
    const liqRec = await pc.waitForTransactionReceipt({ hash: liqTx });
    const kAfterLiq = await pc.getBalance({ address: keeper.account.address });
    assert.equal(kAfterLiq - kBeforeLiq + liqRec.gasUsed * liqRec.effectiveGasPrice, fee);

    // 3. TP/SL execution pays 50% of the position's execFee to the keeper, 50% to the NAV batch (review S-2)
    await pushPrice(PRICE);
    const tpPos = await open(alice, true, 100_000n, 2);
    const encTp = await fhevm.client.encryptValues({
      values: [
        { type: 'uint64', value: 50_000n },
        { type: 'uint64', value: 0n },
      ],
      contractAddress: vault.address,
      userAddress: alice.account.address,
    });
    await (
      await as('DarkPerpVault', vault.address, alice)
    ).write.setTpSl([
      tpPos.id,
      encTp.encryptedValues[0] as Hex,
      encTp.encryptedValues[1] as Hex,
      encTp.inputProof as Hex,
    ]);
    await networkHelpers.time.increase(61);
    await pushPrice(pct(600n));
    await vKeeper.write.requestTriggerCheck([tpPos.id]);
    const tpDec = await fhevm.helpers.decryptPublicBoolWithSignatures({
      ebool: (await vault.read.getPendingCheck([tpPos.id, TRIGGER]))[2] as Hex,
    });
    const kBeforeTp = await pc.getBalance({ address: keeper.account.address });
    const tpTx = await vKeeper.write.finalizeTrigger([tpPos.id, true, tpDec.checkSignaturesArgs.decryptionProof]);
    const tpRec = await pc.waitForTransactionReceipt({ hash: tpTx });
    const kAfterTp = await pc.getBalance({ address: keeper.account.address });
    assert.equal(kAfterTp - kBeforeTp + tpRec.gasUsed * tpRec.effectiveGasPrice, fee / 2n);

    // 4. LP requests fund their own batch; batch 3 stays isolated when batch 2 settles and pays keeper
    await (await lpVault()).write.requestWithdrawLP([1_000n], { value: fee });
    assert.equal((await vault.read.lpBatch([2n])).keeperFee, half + half + fee);
    await networkHelpers.time.increase(EPOCH);
    await vKeeper.write.requestNavSnapshot(); // closes batch 2, opens batch 3
    await (await lpVault()).write.requestWithdrawLP([1_000n], { value: fee }); // enters batch 3
    const navDec = await fhevm.helpers.decryptPublicUint128WithSignatures({
      euint128: (await vault.read.pendingNavHandle()) as Hex,
    });
    const kBeforeNav = await pc.getBalance({ address: keeper.account.address });
    const navTx = await vKeeper.write.finalizeNavSnapshot([
      navDec.clearValue,
      navDec.checkSignaturesArgs.decryptionProof,
    ]);
    const navRec = await pc.waitForTransactionReceipt({ hash: navTx });
    const kAfterNav = await pc.getBalance({ address: keeper.account.address });
    assert.equal(kAfterNav - kBeforeNav + navRec.gasUsed * navRec.effectiveGasPrice, half + half + fee);
    assert.equal((await vault.read.lpBatch([2n])).keeperFee, 0n);
    assert.equal((await vault.read.lpBatch([3n])).keeperFee, fee);
    assert.equal(await pc.getBalance({ address: vault.address }), fee); // only batch 3 remains, zero trapped BNB

    // Owner can lower execFee to 0
    await vault.write.setExecFee([0n]);
    await pushPrice(PRICE);
    await open(alice, true, 0n, 1);
  });

  void it('keeps the book agent-only', async function () {
    const { h, inputProof } = await encOrder(bob, true, 10_000n, 1);
    const fee = (await vault.read.execFeeBnb()) as bigint;
    await assert.rejects(
      (await as('DarkPerpVault', vault.address, bob)).write.openPosition([0n, h[0], h[1], h[2], inputProof], {
        value: fee,
      }),
      (err: Error) => err.message.includes('NotAgent') || err.message.includes(toFunctionSelector('NotAgent()')),
    );
  });

  void it('splits trade fees 65% LP pool / 25% fee recipient / 10% keeper pot (on daily flush)', async function () {
    const { id } = await open(alice, true, 100_000n, 5); // 500 open fee
    await networkHelpers.time.increase(61);
    await pushPrice(PRICE);
    await (await as('DarkPerpVault', vault.address, alice)).write.closePosition([id]); // 500 close fee -> 1,000 total
    await assert.rejects(vault.write.flushFees()); // batched: at most one flush per day
    await networkHelpers.time.increase(86_400);
    await vault.write.flushFees();
    assert.equal(await tokenBalance(owner), 250n); // 25% of 1,000
    // 65% (650) was dripped into _pool on flushFees (visible on next epoch NAV); 100 sits in the keeper pot, below
    // the 0.2 USDT bounty, so the flusher got nothing
    const { pool } = await publishNav();
    assert.equal(pool, 5_000_650n);
  });
});
