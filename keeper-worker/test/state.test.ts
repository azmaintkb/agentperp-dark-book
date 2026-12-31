import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MemoryKV } from '../src/kv.ts';
import { acquireLock, isEnabled, releaseLock } from '../src/state.ts';

void describe('kill switch and lock', () => {
  void it('defaults to disabled and lets the KV flag override the env var', async () => {
    const kv = new MemoryKV();
    assert.equal(await isEnabled(kv, undefined), false);
    assert.equal(await isEnabled(kv, 'false'), false);
    assert.equal(await isEnabled(kv, 'true'), true);
    await kv.put('keeper:enabled', 'false');
    assert.equal(await isEnabled(kv, 'true'), false);
    await kv.put('keeper:enabled', 'true');
    assert.equal(await isEnabled(kv, 'false'), true);
  });

  void it('refuses a second lock until the first is released', async () => {
    const kv = new MemoryKV();
    const now = 1_000;
    assert.equal(await acquireLock(kv, now, 50), true);
    assert.equal(await acquireLock(kv, now + 1, 50), false);
    await releaseLock(kv);
    assert.equal(await acquireLock(kv, now + 2, 50), true);
  });
});
