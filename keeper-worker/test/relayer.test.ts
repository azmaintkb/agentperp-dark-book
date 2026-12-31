import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createRelayer } from '../src/relayer.ts';
import { extraDataV2 } from '../src/proof.ts';

void describe('relayer client', () => {
  void it('queues a job then returns a packed proof', async () => {
    const extra = extraDataV2(7n, 8n);
    const sig = 'ab'.repeat(65);
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ status: 'queued', requestId: 'r1', result: { jobId: 'job-1' } }), {
          status: 202,
        });
      }
      if (url.endsWith('/job-1')) {
        return new Response(
          JSON.stringify({
            status: 'succeeded',
            requestId: 'r2',
            result: {
              decryptedValue: '0000000000000000000000000000000000000000000000000000000000000001',
              extraData: extra,
              signatures: [sig],
            },
          }),
          { status: 200 },
        );
      }
      return new Response('no', { status: 404 });
    };
    const relayer = createRelayer({ baseUrl: 'https://relayer.testnet.zama.org', fetchFn });
    const queued = await relayer.submit(('0x' + '11'.repeat(32)) as `0x${string}`, extra);
    assert.deepEqual(queued, { status: 'queued', jobId: 'job-1' });
    const done = await relayer.poll('job-1');
    assert.equal(done.status, 'succeeded');
    if (done.status === 'succeeded') {
      assert.equal(done.clear, 1n);
      assert.ok(done.proof.startsWith('0x01'));
    }
  });

  void it('surfaces readiness_check_timed_out as a backoff failure', async () => {
    const fetchFn: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          status: 'failed',
          error: { label: 'readiness_check_timed_out', message: 'Ciphertext not ready' },
        }),
        { status: 503 },
      );
    const relayer = createRelayer({ baseUrl: 'https://relayer.example', fetchFn });
    const res = await relayer.poll('job-x');
    assert.equal(res.status, 'failed');
    if (res.status === 'failed') {
      assert.equal(res.label, 'readiness_check_timed_out');
      assert.equal(res.retryable, true);
    }
  });
});
