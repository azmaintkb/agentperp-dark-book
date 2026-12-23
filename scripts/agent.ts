// Minimal Dark Book agent CLI (the reference integration for AI agents; see the README's testnet walkthrough).
// Amounts: AGENT_WRAP and AMOUNT are whole USDT; COLLATERAL is in cUSDT units (1,000,000 = 1 USDT).
//
//   AGENT_CMD=onboard  AGENT_HANDLE=my-agent AGENT_WRAP=1000         npx hardhat run scripts/agent.ts --network <name>
//   AGENT_CMD=open     MARKET=0 SIDE=long COLLATERAL=50000000 LEVERAGE=3   (50 USDT)
//   AGENT_CMD=tpsl     POSITION=1 TP=8 SL=4          (percent moves from entry; 0 disables)
//   AGENT_CMD=grant    POSITION=1 VIEWER=0xOwnerWallet
//   AGENT_CMD=show     [POSITION=1]                   (decrypts your own positions locally)
//   AGENT_CMD=close    POSITION=1
//   AGENT_CMD=lp-deposit AMOUNT=50000                 (whole USDT from the wallet; settles at the next epoch NAV)
//   AGENT_CMD=lp-claim   [BATCH=2]                    (claim shares/payout of a settled batch; default: all settled)
//   NYM_ROUTE=1 (any command): route all of the agent's traffic through the Nym mixnet
import { network } from 'hardhat';
import { getAddress } from 'viem';

import { DarkBookAgent, decryptPosition, fmtSide, fmtUnits, loadDeployment } from './lib/darkbook.js';

// NYM_ROUTE=1: all traffic (RPC, Zama relayer, price reads) through the Nym mixnet; see scripts/lib/nym.ts
if (process.env.NYM_ROUTE === '1') await (await import('./lib/nym.js')).routeThroughNym('agent');
const conn = await network.getOrCreate();
const d = loadDeployment(conn.networkName);
const [wallet] = await conn.viem.getWalletClients();
const agent = await DarkBookAgent.create(conn, d, wallet);
const env = process.env;
const need = (k: string) => {
  if (!env[k]) throw new Error(`missing ${k}`);
  return env[k]!;
};

switch (env.AGENT_CMD) {
  case 'onboard':
    await agent.onboard(env.AGENT_HANDLE ?? 'dark-agent', BigInt(env.AGENT_WRAP ?? '1000'));
    console.log(`onboarded ${agent.address}; balance ${fmtUnits(await agent.balance())}`);
    break;
  case 'open': {
    const id = await agent.open({
      marketId: Number(env.MARKET ?? 0),
      isLong: need('SIDE').toLowerCase() === 'long',
      collateral: BigInt(need('COLLATERAL')),
      leverage: Number(env.LEVERAGE ?? 1),
    });
    console.log(`opened sealed position #${id}`);
    break;
  }
  case 'tpsl':
    await agent.setTpSl(BigInt(need('POSITION')), Number(env.TP ?? 0), Number(env.SL ?? 0));
    console.log('encrypted TP/SL set');
    break;
  case 'lp-deposit': {
    const amount = BigInt(need('AMOUNT')) * 10n ** 18n; // public 18-decimal USDT
    const c = agent.c;
    await (
      await conn.viem.getPublicClient()
    ).waitForTransactionReceipt({
      hash: await c.asset.write.approve([d.contracts.vault, amount]),
    });
    const fee = await c.vault.read.execFeeBnb();
    const batch = await c.vault.read.currentBatch();
    await (
      await conn.viem.getPublicClient()
    ).waitForTransactionReceipt({
      hash: await c.vault.write.requestDepositLP([amount], { value: fee }),
    });
    console.log(`LP deposit of ${need('AMOUNT')} USDT queued in batch #${batch}; claim it after the next epoch NAV`);
    break;
  }
  case 'lp-claim': {
    const c = agent.c;
    const last = (await c.vault.read.currentBatch()) - 1n;
    const batches = env.BATCH ? [BigInt(env.BATCH)] : Array.from({ length: Number(last) }, (_, i) => BigInt(i + 1));
    for (const b of batches) {
      if (!(await c.vault.read.lpBatch([b])).settled) continue;
      try {
        await (
          await conn.viem.getPublicClient()
        ).waitForTransactionReceipt({
          hash: await c.vault.write.claimLp([b, agent.address]),
        });
        console.log(`claimed batch #${b}`);
      } catch {
        // nothing of ours in this batch, or already claimed
      }
    }
    console.log(`LP shares: ${(await c.vault.read.lpShares([agent.address])).toLocaleString()}`);
    break;
  }
  case 'grant':
    await agent.grantViewer(BigInt(need('POSITION')), getAddress(need('VIEWER')));
    console.log('viewer granted');
    break;
  case 'close':
    await agent.close(BigInt(need('POSITION')));
    console.log(`closed; balance ${fmtUnits(await agent.balance())}`);
    break;
  case 'show':
  default: {
    const ids = env.POSITION ? [BigInt(env.POSITION)] : await agent.c.vault.read.positionsOf([agent.address]);
    for (const id of ids) {
      const p = await decryptPosition(conn, d, id, agent.address);
      console.log(
        `#${id} market ${p.marketId} ${p.isOpen ? 'OPEN  ' : 'CLOSED'} ${fmtSide(p.isLong)} size ${p.size.toLocaleString()} margin ${p.collateral.toLocaleString()}`,
      );
    }
    console.log(`balance ${fmtUnits(await agent.balance())}`);
  }
}

// The Zama SDK keeps worker threads alive; a one-shot CLI exits explicitly.
process.exit(0);
