/**
 * Replay protection. A signed Q402 authorization carries a random uint256
 * nonce; the paywall reserves `chain:payer:nonce` before it calls the relay so
 * the same signed payload can never unlock two responses.
 *
 * The on-chain implementation also rejects a reused nonce, but checking at
 * the edge stops a replay before it costs a relay call.
 */
export interface NonceStore {
  /** Atomically reserve a key. Resolves false when it was already used. */
  reserve(key: string, ttlSeconds: number): Promise<boolean>;
}

/** Per-isolate memory store. Good for tests and sandbox demos, not for production traffic. */
export class MemoryNonceStore implements NonceStore {
  private readonly seen = new Map<string, number>();
  constructor(private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

  async reserve(key: string, ttlSeconds: number): Promise<boolean> {
    const t = this.now();
    for (const [k, exp] of this.seen) if (exp <= t) this.seen.delete(k);
    if (this.seen.has(key)) return false;
    this.seen.set(key, t + ttlSeconds);
    return true;
  }
}

/** Minimal shape of a Workers KV namespace, so this file has no runtime dependency on Workers types. */
export interface KVLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

/**
 * Workers KV store. KV is eventually consistent, so two requests carrying the
 * same payload at the same instant in different locations can both pass.
 * The Q402 contract still rejects the second settlement on-chain, so the
 * worst case is one wasted relay call. Use the Durable Object store for strict
 * edge-level guarantees.
 */
export class KVNonceStore implements NonceStore {
  constructor(private readonly kv: KVLike, private readonly prefix = "q402:nonce:") {}

  async reserve(key: string, ttlSeconds: number): Promise<boolean> {
    const k = this.prefix + key;
    if ((await this.kv.get(k)) !== null) return false;
    // KV's minimum TTL is 60 seconds.
    await this.kv.put(k, "1", { expirationTtl: Math.max(60, ttlSeconds) });
    return true;
  }
}

/** Minimal Durable Object namespace shape. */
export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: string, init?: RequestInit): Promise<Response> };
}

/**
 * Strictly atomic store backed by a Durable Object. Requests are sharded by
 * payer address, so each payer's nonces live in one single-threaded object.
 * Pair it with `Q402NonceDurableObject` exported from this package.
 */
export class DurableObjectNonceStore implements NonceStore {
  constructor(private readonly ns: DurableObjectNamespaceLike) {}

  async reserve(key: string, ttlSeconds: number): Promise<boolean> {
    const shard = key.split(":").slice(0, 2).join(":");
    const stub = this.ns.get(this.ns.idFromName(shard));
    const res = await stub.fetch("https://nonce/reserve", {
      method: "POST",
      body: JSON.stringify({ key, ttlSeconds }),
    });
    if (!res.ok) throw new Error(`nonce store error (HTTP ${res.status})`);
    const { reserved } = (await res.json()) as { reserved: boolean };
    return reserved;
  }
}

interface DurableObjectStateLike {
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<boolean>;
    list<T>(opts?: { limit?: number }): Promise<Map<string, T>>;
  };
}

/**
 * Durable Object class for `DurableObjectNonceStore`. Export it from your
 * Worker entry and bind it in wrangler config (see README).
 */
export class Q402NonceDurableObject {
  constructor(private readonly state: DurableObjectStateLike) {}

  async fetch(request: Request): Promise<Response> {
    const { key, ttlSeconds } = (await request.json()) as { key: string; ttlSeconds: number };
    const now = Math.floor(Date.now() / 1000);
    const existing = await this.state.storage.get<number>(key);
    if (existing !== undefined && existing > now) {
      return Response.json({ reserved: false });
    }
    await this.state.storage.put(key, now + ttlSeconds);
    // Opportunistic cleanup of expired entries.
    const all = await this.state.storage.list<number>({ limit: 200 });
    for (const [k, exp] of all) if (exp <= now) await this.state.storage.delete(k);
    return Response.json({ reserved: true });
  }
}
