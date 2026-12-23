// The Dark Book's USDT collateral end to end: 18-decimal BEP-20 USDT wrapped into 6-decimal cUSDT.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { parseEther, type Hex } from 'viem';

const PRICE = 10n ** 22n;
const USDT = 1_000_000n; // 1 USDT in cUSDT units (6 decimals)

void describe('DarkPerpVault with USDT collateral', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const [owner, lp, alice, keeper] = await viem.getWalletClients();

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
    const execFee = await vault.read.execFeeBnb();
    await vLp.write.requestDepositLP([parseEther('100000')], { value: execFee });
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
    await vA.write.openPosition([0n, h[0], h[1], h[2], inputProof as Hex], { value: execFee });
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

    // Trade fees (10 USDT) split at the daily flush: 65% LP pool, 25% fee recipient, 10% keeper pot.
    // The keeper who calls flushFees earns the flat 0.2 USDT bounty from the pot (1 USDT -> 0.8 USDT left).
    await networkHelpers.time.increase(86_400);
    await (await as('DarkPerpVault', vault.address, keeper)).write.flushFees();
    await vault.write.requestNavSnapshot();
    const nav2 = await fhevm.helpers.decryptPublicUint128WithSignatures({
      euint128: await vault.read.pendingNavHandle(),
    });
    // 100,000 - 100 paid to alice + 6.5
    assert.equal(nav2.clearValue >> 64n, 99_906_500_000n);
    const keeperBal = await fhevm.helpers.decryptUint64({
      euint64: await cusdt.read.confidentialBalanceOf([keeper.account.address]),
      contractAddress: cusdt.address,
      userAddress: keeper.account.address,
    });
    assert.equal(keeperBal, 200_000n); // 0.2 USDT keeper bounty
    // the 25% share (2.5 USDT) goes to the fee recipient as cUSDT
    const ownerBal = await fhevm.helpers.decryptUint64({
      euint64: await cusdt.read.confidentialBalanceOf([owner.account.address]),
      contractAddress: cusdt.address,
      userAddress: owner.account.address,
    });
    assert.equal(ownerBal, 2_500_000n);
  });
});
