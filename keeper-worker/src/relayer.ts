import type { Hex } from 'viem';

import { assembleDecryptionProof, decodeAbiWord } from './proof.ts';

export type RelayerOk = {
  status: 'succeeded';
  clear: bigint;
  proof: Hex;
  extraData: Hex;
};

export type RelayerPending = { status: 'queued'; jobId: string };

export type RelayerFail = {
  status: 'failed';
  label: string;
  message: string;
  retryable: boolean;
};

export type RelayerResult = RelayerOk | RelayerPending | RelayerFail;

export type RelayerClient = {
  submit(handle: Hex, extraData: Hex): Promise<RelayerResult>;
  poll(jobId: string): Promise<RelayerResult>;
};

const TIMEOUT_LABELS = new Set(['readiness_check_timed_out', 'response_timed_out', 'not_ready_for_decryption']);

export function isBackoffLabel(label: string): boolean {
  return TIMEOUT_LABELS.has(label) || label === 'gateway_not_reachable' || label === 'protocol_paused';
}

function errorLabel(body: unknown): { label: string; message: string } {
  if (body && typeof body === 'object') {
    const err =
      (body as { error?: { label?: string; message?: string }; label?: string; message?: string }).error ?? body;
    const rec = err as { label?: string; message?: string };
    return { label: rec.label ?? 'unknown', message: rec.message ?? JSON.stringify(body).slice(0, 200) };
  }
  return { label: 'unknown', message: String(body).slice(0, 200) };
}

function parseSuccess(body: unknown): RelayerOk {
  const rec = body as {
    result?: { decryptedValue?: string; signatures?: string[]; extraData?: string };
  };
  const result = rec.result;
  if (!result?.decryptedValue || !result.signatures?.length) throw new Error('relayer success missing result');
  const extraData = (result.extraData ?? '0x00') as Hex;
  return {
    status: 'succeeded',
    clear: decodeAbiWord(result.decryptedValue),
    proof: assembleDecryptionProof(result.signatures, extraData),
    extraData,
  };
}

export function createRelayer(opts: { baseUrl: string; apiKey?: string; fetchFn?: typeof fetch }): RelayerClient {
  const fetchFn = opts.fetchFn ?? fetch;
  const base = opts.baseUrl.replace(/\/$/, '');

  const headers = (): Record<string, string> => {
    const h: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.apiKey) h['x-api-key'] = opts.apiKey;
    return h;
  };

  async function read(res: Response): Promise<{ http: number; body: unknown }> {
    const text = await res.text();
    try {
      return { http: res.status, body: JSON.parse(text) as unknown };
    } catch {
      return { http: res.status, body: { message: text.slice(0, 200) } };
    }
  }

  function fromBody(http: number, body: unknown): RelayerResult {
    const status = body && typeof body === 'object' ? (body as { status?: string }).status : undefined;
    if (http === 202 || status === 'queued') {
      const jobId =
        (body as { result?: { jobId?: string }; requestId?: string }).result?.jobId ??
        (body as { requestId?: string }).requestId;
      if (!jobId) return { status: 'failed', label: 'missing_job', message: 'queued without jobId', retryable: true };
      return { status: 'queued', jobId };
    }
    if ((http === 200 || status === 'succeeded') && status !== 'failed') {
      try {
        return parseSuccess(body);
      } catch (err) {
        return { status: 'failed', label: 'bad_success', message: (err as Error).message, retryable: true };
      }
    }
    const { label, message } = errorLabel(body);
    return { status: 'failed', label, message, retryable: isBackoffLabel(label) || http === 429 || http >= 500 };
  }

  return {
    async submit(handle, extraData) {
      const res = await fetchFn(`${base}/v2/public-decrypt`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ ciphertextHandles: [handle], extraData }),
      });
      const { http, body } = await read(res);
      return fromBody(http, body);
    },
    async poll(jobId) {
      const res = await fetchFn(`${base}/v2/public-decrypt/${jobId}`, { headers: headers() });
      const { http, body } = await read(res);
      return fromBody(http, body);
    },
  };
}
