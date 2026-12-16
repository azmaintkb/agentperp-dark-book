// The Dark Book with USDT collateral: 18-decimal BEP-20 USDT wrapped into 6-decimal cUSDT, the default setup.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { parseEther, zeroAddress, type Hex } from 'viem';

const PRICE = 10n ** 22n;
const USDT = 1_000_000n; // 1 USDT in cUSDT units (6 decimals)

void describe('DarkPerpVault with USDT collateral', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const [owner, lp, alice] = await viem.getWalletClients();

  const as = async (name: string, address: Hex, wallet: any): Promise<any> =>
    viem.getContractAt(name as any, address, { client: { wallet } });

  void it('wraps USDT into 6-decimal cUSDT and settles a full LP + trade cycle in it', async function () {
    const usdt = await viem.deployContract('TestUSDT');
    const registry = await viem.deployContract('TestAgentRegistry');
    const oracle = await viem.deployContract('MirrorPriceOracle', [owner.account.address]);
    const cusdt = await viem.deployContract('ConfidentialUSDT', [usdt.address]);
    const vault = await viem.deployContract('DarkPerpVault', [
      cusdt.address,
      registry.address,
      oracle.address,
      owner.account.address,
      owner.account.address,
      zeroAddress, // 95% fee share goes to the LP pool, not burned
      parseEther('0.1'), // flat order fee: 0.1 USDT
    ]);
    assert.equal(await cusdt.read.decimals(), 6);
    assert.equal(await cusdt.read.rate(), 10n ** 12n);
    assert.equal((await vault.read.asset()).toLowerCase(), usdt.address.toLowerCase());

    await oracle.write.setReporter([owner.account.address, true]);
    await oracle.write.push([0n, PRICE, PRICE]);
    // max 1M USDT per position, 5M per side, min collateral 10 USDT
    await vault.write.addMarket(['AGCBNB', 0, 1_000_000n * USDT, 5_000_000n * USDT, 10n * USDT]);

    // LP: 100k USDT, queued and settled at the first epoch NAV
    await (await as('TestAgentRegistry', registry.address, lp)).write.register(['lp']);
    const usdtLp = await as('TestUSDT', usdt.address, lp);
    await usdtLp.write.faucet();
    await usdtLp.write.approve([vault.address, parseEther('100000')]);
    const vLp = await as('DarkPerpVault', vault.address, lp);
    await vLp.write.requestDepositLP([parseEther('100000')]);
    await vault.write.requestNavSnapshot();
    const nav = await fhevm.helpers.decryptPublicUint128WithSignatures({
      euint128: await vault.read.pendingNavHandle(),
    });
    await vault.write.finalizeNavSnapshot([nav.clearValue, nav.checkSignaturesArgs.decryptionProof]);
    await vLp.write.claimLp([1n, lp.account.address]);
    assert.equal(await vault.read.lastNav(), 100_000n * USDT);

    // Alice: wraps 10k USDT, opens 1,000 USDT x5 long
    await (await as('TestAgentRegistry', registry.address, alice)).write.register(['alice']);
    const usdtA = await as('TestUSDT', usdt.address, alice);
    await usdtA.write.faucet();
    await usdtA.write.approve([cusdt.address, parseEther('10000')]);
    const cA = await as('ConfidentialUSDT', cusdt.address, alice);
    await cA.write.wrap([alice.account.address, parseEther('10000')]);
    await cA.write.setOperator([vault.address, 2n ** 47n]);
    await usdtA.write.approve([vault.address, parseEther('10')]); // order fees
    const { encryptedValues, inputProof } = await fhevm.client.encryptValues({
      values: [
        { type: 'bool', value: true },
        { type: 'uint64', value: 1_000n * USDT },
        { type: 'uint8', value: 5 },
      ],
      contractAddress: vault.address,
      userAddress: alice.account.address,
    });
    const h = encryptedValues as unknown as Hex[];
    const vA = await as('DarkPerpVault', vault.address, alice);
    await vA.write.openPosition([0n, h[0], h[1], h[2], inputProof as Hex]);
    const id = await vault.read.positionCount();

    // +2% -> gain 100 USDT on 5,000 size; fees 5 USDT each way
    await networkHelpers.time.increase(61);
    await oracle.write.push([0n, (PRICE * 102n) / 100n, (PRICE * 102n) / 100n]);
    await vA.write.closePosition([id]);
    const bal = await fhevm.helpers.decryptUint64({
      euint64: await cusdt.read.confidentialBalanceOf([alice.account.address]),
      contractAddress: cusdt.address,
      userAddress: alice.account.address,
    });
    assert.equal(bal, 9_000n * USDT + 995n * USDT + 100n * USDT - 5n * USDT); // 10,090 USDT

    // 95% of the fees join the LP pool at the daily flush: 9.5 USDT of trade fees + 0.095 USDT of the order fee
    assert.equal(await vault.read.poolOrderFees(), parseEther('0.095'));
    await networkHelpers.time.increase(86_400);
    await vault.write.flushFees();
    assert.equal(await vault.read.poolOrderFees(), 0n);
    await vault.write.requestNavSnapshot();
    const nav2 = await fhevm.helpers.decryptPublicUint128WithSignatures({
      euint128: await vault.read.pendingNavHandle(),
    });
    // 100,000 - 100 paid to alice + 9.5 + 0.095
    assert.equal(nav2.clearValue >> 64n, 99_909_595_000n);
    // the 5% shares go to the fee recipient: 0.005 USDT public order fee
    assert.equal(await usdt.read.balanceOf([owner.account.address]), parseEther('0.005'));
  });
});
