import { describe, expect, it } from "vitest";
import app from "../examples/quote-api/index";
import { q402Fetch } from "../src/client";
import { withQ402Paywall } from "../src/worker";
import { baseConfig, newBuyer, settlementOf } from "./helpers";

const env = {
  Q402_MODE: "sandbox" as const,
  Q402_PAY_TO: "0x1111111111111111111111111111111111111111" as const,
  Q402_NETWORKS: "base,bnb",
  Q402_TOKENS: "USDC,USDT",
};
const appFetch = ((input: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(input, init), env)) as typeof fetch;

describe("demo Worker (Hono, sandbox)", () => {
  it("serves free routes and the discovery manifest", async () => {
    expect((await appFetch("https://demo.test/")).status).toBe(200);
    const d = await appFetch("https://demo.test/.well-known/x402");
    expect(d.status).toBe(200);
    expect(((await d.json()) as any).resources).toHaveLength(3);
  });

  it("asks for payment on /api/quote", async () => {
    const res = await appFetch("https://demo.test/api/quote");
    expect(res.status).toBe(402);
    expect(res.headers.get("PAYMENT-REQUIRED")).toBeTruthy();
  });

  it("pays and receives a quote with q402Fetch", async () => {
    const buyer = newBuyer();
    const { response, paid } = await q402Fetch("https://demo.test/api/quote/3", undefined, {
      account: buyer,
      maxPrice: "0.05",
      allowedPayTo: [env.Q402_PAY_TO],
      prefer: [{ chain: "bnb", token: "USDT" }],
      fetch: appFetch,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 3, author: "Mark Twain" });
    expect(paid?.requirement.extra).toMatchObject({ chain: "bnb", token: "USDT" });
    expect(settlementOf(response)).toMatchObject({ success: true, sandbox: true, payer: buyer.address });
    expect(response.headers.get("X-Q402-Network")).toBe("eip155:56");
  });

  it("rejects bad weather input before charging", async () => {
    const res = await appFetch("https://demo.test/api/weather?lat=abc");
    expect(res.status).toBe(400);
  });

  it("q402Fetch refuses to pay above maxPrice", async () => {
    await expect(
      q402Fetch("https://demo.test/api/quote", undefined, { account: newBuyer(), maxPrice: "0.001", fetch: appFetch }),
    ).rejects.toThrow(/maxPrice/);
  });

  it("q402Fetch refuses recipients outside the allowlist", async () => {
    await expect(
      q402Fetch("https://demo.test/api/quote", undefined, {
        account: newBuyer(),
        maxPrice: "1",
        allowedPayTo: ["0x9999999999999999999999999999999999999999"],
        fetch: appFetch,
      }),
    ).rejects.toThrow(/allowedPayTo/);
  });

  it("live mode refuses the placeholder payTo", async () => {
    const res = await app.fetch(new Request("https://demo.test/api/quote"), {
      ...env,
      Q402_MODE: "live",
      Q402_API_KEY: "q402_test_x",
      Q402_PAY_TO: "0x000000000000000000000000000000000000dEaD",
    });
    expect(res.status).toBe(500);
  });
});

describe("withQ402Paywall (plain module Worker)", () => {
  it("protects a bare fetch handler", async () => {
    const worker = withQ402Paywall(() => baseConfig(), async () => new Response("paid content"));
    const e = {};
    const f = ((i: RequestInfo | URL, init?: RequestInit) => worker.fetch(new Request(i, init), e, {})) as typeof fetch;
    expect((await f("https://w.test/paid")).status).toBe(402);
    expect((await f("https://w.test/free")).status).toBe(200);
    const { response } = await q402Fetch("https://w.test/paid", undefined, { account: newBuyer(), maxPrice: "0.01", fetch: f });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("paid content");
  });
});
