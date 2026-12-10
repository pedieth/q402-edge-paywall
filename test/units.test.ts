import { describe, expect, it, vi } from "vitest";
import { matchRoute } from "../src/routes";
import { toAtomic } from "../src/chains";
import { DurableObjectNonceStore, KVNonceStore, MemoryNonceStore, Q402NonceDurableObject } from "../src/nonce-store";
import { decodeHeader, encodeHeader } from "../src/encoding";

describe("routes", () => {
  const routes = {
    "GET /api/quote": { price: "0.01" },
    "GET /api/quote/:id": { price: "0.02" },
    "POST /api/files/*": { price: "0.03" },
    "* /any": { price: "0.04" },
  };
  it("matches exact paths, params, wildcards and any-method", () => {
    expect(matchRoute(routes, "GET", "/api/quote")?.pricing.price).toBe("0.01");
    expect(matchRoute(routes, "GET", "/api/quote/")?.pricing.price).toBe("0.01");
    expect(matchRoute(routes, "GET", "/api/quote/7")?.pricing.price).toBe("0.02");
    expect(matchRoute(routes, "POST", "/api/files/a/b.txt")?.pricing.price).toBe("0.03");
    expect(matchRoute(routes, "DELETE", "/any")?.pricing.price).toBe("0.04");
  });
  it("treats HEAD like GET and ignores other methods", () => {
    expect(matchRoute(routes, "HEAD", "/api/quote")).toBeDefined();
    expect(matchRoute(routes, "POST", "/api/quote")).toBeUndefined();
    expect(matchRoute(routes, "GET", "/api/quotes")).toBeUndefined();
  });
});

describe("toAtomic", () => {
  it("converts without floating point error", () => {
    expect(toAtomic("0.01", 6)).toBe(10_000n);
    expect(toAtomic("0.1", 18)).toBe(100_000_000_000_000_000n);
    expect(toAtomic("12.345678", 6)).toBe(12_345_678n);
  });
  it("rejects bad input", () => {
    expect(() => toAtomic("1e-3", 6)).toThrow();
    expect(() => toAtomic("0", 6)).toThrow(/greater than zero/);
    expect(() => toAtomic("0.1234567", 6)).toThrow(/decimal places/);
  });
});

describe("encoding", () => {
  it("round-trips unicode JSON through base64", () => {
    const v = { a: "é ✓", n: 1 };
    expect(decodeHeader(encodeHeader(v))).toEqual(v);
  });
});

describe("nonce stores", () => {
  it("memory store rejects reuse until the TTL passes", async () => {
    let t = 1000;
    const s = new MemoryNonceStore(() => t);
    expect(await s.reserve("k", 10)).toBe(true);
    expect(await s.reserve("k", 10)).toBe(false);
    t += 11;
    expect(await s.reserve("k", 10)).toBe(true);
  });

  it("KV store uses a prefix and a TTL of at least 60s", async () => {
    const data = new Map<string, string>();
    const kv = {
      get: vi.fn(async (k: string) => data.get(k) ?? null),
      put: vi.fn(async (k: string, v: string) => void data.set(k, v)),
    };
    const s = new KVNonceStore(kv);
    expect(await s.reserve("base:0xabc:1", 5)).toBe(true);
    expect(kv.put).toHaveBeenCalledWith("q402:nonce:base:0xabc:1", "1", { expirationTtl: 60 });
    expect(await s.reserve("base:0xabc:1", 5)).toBe(false);
  });

  it("Durable Object store reserves atomically per payer", async () => {
    const storage = new Map<string, number>();
    const state = {
      storage: {
        get: async (k: string) => storage.get(k) as any,
        put: async (k: string, v: any) => void storage.set(k, v),
        delete: async (k: string) => storage.delete(k),
        list: async () => new Map(storage) as any,
      },
    };
    const obj = new Q402NonceDurableObject(state);
    const ids: string[] = [];
    const ns = {
      idFromName: (n: string) => (ids.push(n), n),
      get: () => ({ fetch: (url: string, init?: RequestInit) => obj.fetch(new Request(url, init)) }),
    };
    const s = new DurableObjectNonceStore(ns);
    expect(await s.reserve("bnb:0xabc:42", 300)).toBe(true);
    expect(await s.reserve("bnb:0xabc:42", 300)).toBe(false);
    expect(await s.reserve("bnb:0xabc:43", 300)).toBe(true);
    expect(ids[0]).toBe("bnb:0xabc");
  });
});
