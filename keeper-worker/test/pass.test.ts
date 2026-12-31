import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Hex } from 'viem';

import { DEFAULT_RULES } from '../../scripts/lib/keeper-rules.ts';
import type { Chain, PendingCheck, PositionView } from '../src/chain.ts';
import { MemoryKV } from '../src/kv.ts';
import { runPass } from '../src/pass.ts';
import type { RelayerClient, RelayerResult } from '../src/relayer.ts';
import { loadState } from '../src/state.ts';

const ENTRY = 10n ** 30n;
const HANDLE = ('0x' + '11'.repeat(32)) as Hex;
const PROOF = ('0x01' + '22'.repeat(65)) as Hex;

function fakeChain(opts: { pending?: PendingCheck; sendEnabled: boolean; sends: string[] }): Chain {
  const position: PositionView = {
    id: 1n,
    marketId: 0,
    openedAt: 1n,
    isOpen: true,
    hasTrigger: true,
    entryPrice: ENTRY,
    tpPpm: ('0x' + 'aa'.repeat(32)) as Hex,
    slPpm: ('0x' + 'bb'.repeat(32)) as Hex,
  };
  let pending = opts.pending ?? {
    requestedAt: 0n,
    price: 0n,
    handle: ('0x' + '00'.repeat(32)) as Hex,
    stillValid: false,
  };
  const idle: PendingCheck = { requestedAt: 0n, price: 0n, handle: ('0x' + '00'.repeat(32)) as Hex, stillValid: false };
  return {
    public: {} as Chain['public'],
    wallet: null,
    address: null,
    now: async () => 1_000n,
    balance: async () => null,
    extraData: async () => ('0x02' + '07'.padEnd(64, '0') + '08'.padEnd(64, '0')) as Hex,
    positionCount: async () => 1n,
    getPosition: async () => position,
    getPendingCheck: async (_id, kind) => (kind === 2 ? pending : idle),
    getPrices: async () => {
      const twap = (ENTRY * 950_000n) / 1_000_000n;
      return { spot: twap, twap, updatedAt: 1_000n };
    },
    navPending: async () => false,
    navRequestedAt: async () => 0n,
    pendingNavHandle: async () => HANDLE,
    pendingBatch: async () => 1n,
    simulateNav: async () => ({ ok: false, reason: 'epoch has too few trades to publish without isolating one' }),
    send: async (label) => {
      opts.sends.push(label);
      if (!opts.sendEnabled) return { skipped: true, reason: 'sending disabled' };
      if (label.startsWith('request trig')) {
        pending = { requestedAt: 1_000n, price: (ENTRY * 950_000n) / 1_000_000n, handle: HANDLE, stillValid: true };
      }
      if (label.startsWith('finalize trig')) {
        pending = { ...pending, stillValid: false };
        position.isOpen = false;
      }
      return { hash: ('0x' + 'cd'.repeat(32)) as Hex };
    },
  };
}

void describe('keeper pass', () => {
  void it('does not send when the kill switch is off, and records the would-be requests', async () => {
    const kv = new MemoryKV();
    const sends: string[] = [];
    const relayer: RelayerClient = {
      submit: async () => {
        throw new Error('dry-run must not submit decrypt jobs');
      },
      poll: async () => {
        throw new Error('no job');
      },
    };
    const stats = await runPass({
      kv,
      chain: fakeChain({ sendEnabled: false, sends }),
      relayer,
      prices: null,
      sendEnabled: false,
      freshTimestamps: true,
      navEverySeconds: 600,
      backoffSeconds: 2700,
      rules: DEFAULT_RULES,
      log: () => undefined,
      nowSeconds: 2_000,
    });
    assert.ok(sends.some((s) => s.startsWith('request trig')));
    assert.ok(stats.wouldSend.some((s) => s.startsWith('request trig')));
    assert.equal(stats.triggered, 0);
  });

  void it('finalizes a pending trigger on a later tick once the relayer proof is ready', async () => {
    const kv = new MemoryKV();
    const sends: string[] = [];
    let polls = 0;
    const relayer: RelayerClient = {
      submit: async () => ({ status: 'queued', jobId: 'job-9' }),
      poll: async (): Promise<RelayerResult> => {
        polls++;
        return { status: 'succeeded', clear: 1n, proof: PROOF, extraData: '0x00' };
      },
    };
    const pending: PendingCheck = {
      requestedAt: 1_000n,
      price: (ENTRY * 950_000n) / 1_000_000n,
      handle: HANDLE,
      stillValid: true,
    };
    const chain = fakeChain({ pending, sendEnabled: true, sends });
    const first = await runPass({
      kv,
      chain,
      relayer,
      prices: null,
      sendEnabled: true,
      freshTimestamps: true,
      navEverySeconds: 600,
      backoffSeconds: 2700,
      rules: DEFAULT_RULES,
      log: () => undefined,
      nowSeconds: 2_000,
    });
    assert.equal(first.triggered, 0);
    assert.equal((await loadState(kv)).jobs['trig:1']?.jobId, 'job-9');

    const second = await runPass({
      kv,
      chain,
      relayer,
      prices: null,
      sendEnabled: true,
      freshTimestamps: true,
      navEverySeconds: 0,
      backoffSeconds: 2700,
      rules: DEFAULT_RULES,
      log: () => undefined,
      nowSeconds: 2_060,
    });
    assert.equal(second.triggered, 1);
    assert.ok(sends.some((s) => s.startsWith('finalize trig')));
  });

  void it('backs off after readiness_check_timed_out instead of re-requesting', async () => {
    const kv = new MemoryKV();
    const sends: string[] = [];
    const relayer: RelayerClient = {
      submit: async () => ({
        status: 'failed',
        label: 'readiness_check_timed_out',
        message: 'not ready',
        retryable: true,
      }),
      poll: async () => ({ status: 'queued', jobId: 'x' }),
    };
    const pending: PendingCheck = {
      requestedAt: 100n,
      price: ENTRY,
      handle: HANDLE,
      stillValid: false,
    };
    await runPass({
      kv,
      chain: fakeChain({ pending, sendEnabled: true, sends }),
      relayer,
      prices: null,
      sendEnabled: true,
      freshTimestamps: true,
      navEverySeconds: 600,
      backoffSeconds: 2700,
      rules: DEFAULT_RULES,
      log: () => undefined,
      nowSeconds: 5_000,
    });
    const sendsAfterFirst = sends.length;
    await runPass({
      kv,
      chain: fakeChain({ pending, sendEnabled: true, sends }),
      relayer,
      prices: null,
      sendEnabled: true,
      freshTimestamps: true,
      navEverySeconds: 0,
      backoffSeconds: 2700,
      rules: DEFAULT_RULES,
      log: () => undefined,
      nowSeconds: 5_060,
    });
    assert.equal(sends.length, sendsAfterFirst);
    const state = await loadState(kv);
    assert.ok((state.backoffUntil['trig:1'] ?? 0) > 5_060);
  });
});
