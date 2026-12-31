import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { assembleDecryptionProof, decodeBool, decodeAbiWord, extraDataV2 } from '../src/proof.ts';
import { CheckPlanner } from '../../scripts/lib/keeper-rules.ts';

void describe('proof packing', () => {
  void it('builds extraData v2 with 0x07 / 0x08 tags', () => {
    const extra = extraDataV2(
      0x700000000000000000000000000000000000000000000000000000000000001n,
      0x800000000000000000000000000000000000000000000000000000000000001n,
    );
    assert.equal(extra.length, 132);
    assert.equal(extra.slice(0, 4), '0x02');
    assert.equal(extra.slice(4, 6), '07');
    assert.equal(extra.slice(68, 70), '08');
  });

  void it('packs numSigners + 65-byte signatures + extraData', () => {
    const sig = '11'.repeat(65);
    const extra = extraDataV2(7n, 8n);
    const proof = assembleDecryptionProof([sig, sig], extra);
    const bytes = proof.slice(2);
    assert.equal(bytes.slice(0, 2), '02');
    assert.equal(bytes.length, (1 + 65 * 2) * 2 + extra.length - 2);
    assert.ok(proof.endsWith(extra.slice(2)));
  });

  void it('treats v0 extraData 0x00 as an empty signed tail', () => {
    const sig = '22'.repeat(65);
    const proof = assembleDecryptionProof([sig], '0x00');
    assert.equal(proof.length, 2 + (1 + 65) * 2);
  });

  void it('decodes ABI words from the relayer', () => {
    assert.equal(decodeBool('0000000000000000000000000000000000000000000000000000000000000001'), true);
    assert.equal(decodeBool('0000000000000000000000000000000000000000000000000000000000000000'), false);
    assert.equal(
      decodeAbiWord('000000000000000000000000000000000000000c03a26cdc0000000000000000'),
      0xc03a26cdc0000000000000000n,
    );
  });
});

void describe('CheckPlanner snapshot', () => {
  void it('round-trips cleared liquidation and trigger memory', () => {
    const ENTRY = 10n ** 30n;
    const at = (ppm: bigint) => (ENTRY * (1_000_000n + ppm)) / 1_000_000n;
    const p = new CheckPlanner();
    p.liquidationCleared(1n, ENTRY, 0n, at(-119_000n), 10n);
    p.triggerCleared(1n, ENTRY, 'a:b', at(50_000n), 60n);
    const q = new CheckPlanner();
    q.restore(p.snapshot());
    assert.equal(q.liquidationDue(1n, ENTRY, 0n, at(-120_000n), 10n), false);
    assert.equal(q.liquidationDue(1n, ENTRY, 0n, at(-122_000n), 10n), true);
    const feed = { spot: at(50_000n), twap: at(50_000n), updatedAt: 0n };
    assert.equal(q.triggerDue(1n, ENTRY, 0n, 'a:b', feed, 61n), false);
  });
});
