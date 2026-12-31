/** Minimal KV surface used by the keeper. Workers KV and the in-memory test double both fit. */
export type KeeperKV = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
};

export class MemoryKV implements KeeperKV {
  readonly store = new Map<string, { value: string; expiresAt?: number }>();

  async get(key: string): Promise<string | null> {
    const row = this.store.get(key);
    if (!row) return null;
    if (row.expiresAt !== undefined && Date.now() / 1000 >= row.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return row.value;
  }

  async put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> {
    const expiresAt = opts?.expirationTtl ? Math.floor(Date.now() / 1000) + opts.expirationTtl : undefined;
    this.store.set(key, { value, expiresAt });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

export function workersKV(kv: KVNamespace): KeeperKV {
  return {
    get: (key) => kv.get(key),
    put: (key, value, opts) => kv.put(key, value, opts),
    delete: (key) => kv.delete(key),
  };
}

export async function getJSON<T>(kv: KeeperKV, key: string): Promise<T | null> {
  const raw = await kv.get(key);
  if (!raw) return null;
  return JSON.parse(raw) as T;
}

export async function putJSON(kv: KeeperKV, key: string, value: unknown, opts?: { expirationTtl?: number }) {
  await kv.put(key, JSON.stringify(value), opts);
}
