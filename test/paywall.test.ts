import { describe, expect, it, vi } from "vitest";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { createQ402Paywall } from "../src/paywall";
import { Q402RelayClient, SANDBOX_FACILITATOR } from "../src/relay";
import { createPaymentHeader, signPayment } from "../src/client";
import { decodeHeader, encodeHeader } from "../src/encoding";
import { CHAINS } from "../src/chains";
import type { PaymentRequired } from "../src/types";
import {
  API_KEY,
  FACILITATOR,
  PAY_TO,
  baseConfig,
  challengeFor,
  mockRelay,
  newBuyer,
  ok,
  pick,
  settlementOf,
} from "./helpers";

const livePaywall = (relayOpts?: Parameters<typeof mockRelay>[0], over = {}) => {
  const relay = mockRelay(relayOpts);
  const pw = createQ402Paywall(
    baseConfig({
      mode: "live",
      apiKey: API_KEY,
      relay: new Q402RelayClient({ apiKey: API_KEY, fetch: relay.fetchMock as unknown as typeof fetch }),
      ...over,
    }),
  );
  return { pw, ...relay };
};

const paidRequest = (header: string, name = "PAYMENT-SIGNATURE", url = "https://api.test/paid") =>
  new Request(url, { headers: { [name]: header } });

describe("402 challenge", () => {
  it("passes unpriced routes straight through", async () => {
    const pw = createQ402Paywall(baseConfig());
    const res = await pw.handle(new Request("https://api.test/free"), ok);
    expect(res.status).toBe(200);
    expect(res.headers.get("PAYMENT-RESPONSE")).toBeNull();
  });

  it("returns x402 v2 requirements for every chain and token", async () => {
    const pw = createQ402Paywall(baseConfig());
    const { res, accepts } = await challengeFor(pw);
    expect(res.status).toBe(402);
    expect(accepts).toHaveLength(4);
    const header = decodeHeader<PaymentRequired>(res.headers.get("PAYMENT-REQUIRED")!);
    expect(header.x402Version).toBe(2);
    expect(header.accepts).toEqual(accepts);

    const baseUsdc = pick(accepts, "base", "USDC");
    expect(baseUsdc).toMatchObject({
      scheme: "q402",
      network: "eip155:8453",
      amount: "10000",
      asset: CHAINS.base.tokens.USDC.address,
      payTo: PAY_TO,
    });
    expect(baseUsdc.extra.facilitator).toBe(SANDBOX_FACILITATOR);
    expect(baseUsdc.extra.implContract).toBe(CHAINS.base.implContract);
    // BNB Chain stablecoins use 18 decimals.
    expect(pick(accepts, "bnb", "USDT").amount).toBe("10000000000000000");
  });

  it("honours per-route networks, tokens and payTo", async () => {
    const other = "0x3333333333333333333333333333333333333333";
    const pw = createQ402Paywall(
      baseConfig({ routes: { "GET /paid": { price: "0.5", networks: ["bnb"], tokens: ["USDT"], payTo: other } } }),
    );
    const { accepts } = await challengeFor(pw);
    expect(accepts).toHaveLength(1);
    expect(accepts[0]).toMatchObject({ network: "eip155:56", payTo: other, amount: "500000000000000000" });
  });

  it("runs validate before asking for payment", async () => {
    const pw = createQ402Paywall(
      baseConfig({ routes: { "GET /paid": { price: "0.01", validate: () => new Response("bad", { status: 400 }) } } }),
    );
    const res = await pw.handle(new Request("https://api.test/paid"), ok);
    expect(res.status).toBe(400);
  });

  it("serves a free discovery manifest", async () => {
    const pw = createQ402Paywall(baseConfig());
    const res = await pw.handle(new Request("https://api.test/.well-known/x402"), ok);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.resources[0]).toMatchObject({ route: "GET /paid", price: "0.01", currency: "USD" });
  });
});

describe("sandbox mode", () => {
  it("settles offline and serves the resource with receipt headers", async () => {
    const pw = createQ402Paywall(baseConfig());
    const { accepts } = await challengeFor(pw);
    const buyer = newBuyer();
    const header = await createPaymentHeader({ account: buyer, requirement: pick(accepts, "base", "USDT"), authorizationNonce: 0 });
    const handler = vi.fn(ok);
    const res = await pw.handle(paidRequest(header), handler);
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
    expect(await res.json()).toEqual({ secret: 42 });
    expect(res.headers.get("X-Q402-Mode")).toBe("sandbox");
    expect(res.headers.get("X-Q402-Tx-Hash")).toMatch(/^0x[0-9a-f]{64}$/);
    expect(res.headers.get("X-Q402-Receipt-Id")).toMatch(/^rct_sandbox_/);
    expect(settlementOf(res)).toMatchObject({ success: true, network: "eip155:8453", payer: buyer.address, sandbox: true });
  });

  it("accepts the x402 v1 X-PAYMENT header", async () => {
    const pw = createQ402Paywall(baseConfig());
    const { accepts } = await challengeFor(pw);
    const header = encodeHeader(
      await signPayment({ account: newBuyer(), requirement: pick(accepts, "bnb", "USDC"), authorizationNonce: 3, x402Version: 1 }),
    );
    const res = await pw.handle(paidRequest(header, "X-PAYMENT"), ok);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-PAYMENT-RESPONSE")).toBe(res.headers.get("PAYMENT-RESPONSE"));
  });
});

describe("live mode with a mocked Q402 relay", () => {
  it("fetches the facilitator and POSTs the signed payload to /api/relay", async () => {
    const { pw, calls } = livePaywall();
    const { accepts } = await challengeFor(pw);
    const req = pick(accepts, "bnb", "USDT");
    expect(req.extra.facilitator).toBe(FACILITATOR);

    const buyer = newBuyer();
    const env = await signPayment({ account: buyer, requirement: req, authorizationNonce: 7 });
    const res = await pw.handle(paidRequest(encodeHeader(env)), ok);
    expect(res.status).toBe(200);

    const relayCall = calls.find((c) => c.url === "https://q402.quackai.ai/api/relay")!;
    expect(relayCall.body).toMatchObject({
      apiKey: API_KEY,
      chain: "bnb",
      token: "USDT",
      from: buyer.address,
      to: PAY_TO,
      amount: "10000000000000000",
      nonce: env.payload.nonce,
      deadline: env.payload.deadline,
      witnessSig: env.payload.witnessSig,
      facilitator: FACILITATOR,
      authorization: { chainId: 56, address: CHAINS.bnb.implContract, nonce: 7 },
    });
    expect(res.headers.get("X-Q402-Receipt-Id")).toBe("rct_test123");
    expect(res.headers.get("X-Q402-Receipt-Url")).toBe("https://q402.quackai.ai/receipt/rct_test123");
    expect(res.headers.get("X-Q402-Tx-Hash")).toBe("0x" + "ab".repeat(32));
    // facilitator is cached: one /relay/info call across two requests
    expect(calls.filter((c) => c.url.endsWith("/relay/info"))).toHaveLength(1);
  });

  it("calls onSettled with the payer and result", async () => {
    const onSettled = vi.fn();
    const { pw } = livePaywall(undefined, { onSettled });
    const { accepts } = await challengeFor(pw);
    const buyer = newBuyer();
    await pw.handle(paidRequest(await createPaymentHeader({ account: buyer, requirement: accepts[0], authorizationNonce: 0 })), ok);
    expect(onSettled).toHaveBeenCalledWith(expect.objectContaining({ route: "GET /paid", payer: buyer.address }));
  });

  it("rejects a replayed payment and relays only once", async () => {
    const { pw, calls } = livePaywall();
    const { accepts } = await challengeFor(pw);
    const header = await createPaymentHeader({ account: newBuyer(), requirement: accepts[0], authorizationNonce: 0 });
    expect((await pw.handle(paidRequest(header), ok)).status).toBe(200);
    const again = await pw.handle(paidRequest(header), ok);
    expect(again.status).toBe(402);
    expect(((await again.json()) as any).error).toMatch(/^nonce_already_used/);
    expect(calls.filter((c) => c.url.endsWith("/api/relay"))).toHaveLength(1);
  });

  it.each([
    [400, 402, /^settlement_failed: insufficient balance/],
    [402, 503, undefined],
    [500, 503, undefined],
    [429, 429, undefined],
  ])("relay HTTP %i -> paywall %i and the handler never runs", async (relayStatus, expected, errorRe) => {
    const { pw } = livePaywall({ status: relayStatus, body: { error: "insufficient balance" } });
    const { accepts } = await challengeFor(pw);
    const handler = vi.fn(ok);
    const res = await pw.handle(
      paidRequest(await createPaymentHeader({ account: newBuyer(), requirement: accepts[0], authorizationNonce: 0 })),
      handler,
    );
    expect(res.status).toBe(expected);
    expect(handler).not.toHaveBeenCalled();
    expect(res.headers.get("PAYMENT-RESPONSE")).toBeNull();
    if (errorRe) expect(((await res.json()) as any).error).toMatch(errorRe);
  });

  it("does not serve when the relay answers 200 without success", async () => {
    const { pw } = livePaywall({ body: { success: false, error: "reverted" } });
    const { accepts } = await challengeFor(pw);
    const handler = vi.fn(ok);
    const res = await pw.handle(
      paidRequest(await createPaymentHeader({ account: newBuyer(), requirement: accepts[0], authorizationNonce: 0 })),
      handler,
    );
    expect(res.status).toBe(503);
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not serve when the relay is unreachable", async () => {
    const { pw } = livePaywall({ throws: true });
    const { accepts } = await challengeFor(pw);
    const handler = vi.fn(ok);
    const res = await pw.handle(
      paidRequest(await createPaymentHeader({ account: newBuyer(), requirement: accepts[0], authorizationNonce: 0 })),
      handler,
    );
    expect(res.status).toBe(503);
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns 503 when the facilitator cannot be read", async () => {
    const pw = createQ402Paywall(
      baseConfig({
        mode: "live",
        apiKey: API_KEY,
        relay: new Q402RelayClient({ apiKey: API_KEY, fetch: (async () => new Response("down", { status: 500 })) as typeof fetch }),
      }),
    );
    const res = await pw.handle(new Request("https://api.test/paid"), ok);
    expect(res.status).toBe(503);
  });
});

describe("payment verification", () => {
  const setup = async () => {
    const { pw, calls } = livePaywall();
    const { accepts } = await challengeFor(pw);
    return { pw, calls, req: pick(accepts, "base", "USDC") };
  };
  const expectRejected = async (pw: ReturnType<typeof createQ402Paywall>, header: string, code: string, calls: any[]) => {
    const handler = vi.fn(ok);
    const res = await pw.handle(paidRequest(header), handler);
    expect(res.status).toBe(402);
    expect(((await res.json()) as any).error).toMatch(new RegExp(`^${code}`));
    expect(handler).not.toHaveBeenCalled();
    expect(calls.filter((c) => c.url.endsWith("/api/relay"))).toHaveLength(0);
  };

  it("rejects garbage headers", async () => {
    const { pw, calls } = await setup();
    await expectRejected(pw, "not-base64!!", "invalid_payload", calls);
  });

  it("rejects an underpayment even when it is validly signed", async () => {
    const { pw, calls, req } = await setup();
    const header = await createPaymentHeader({ account: newBuyer(), requirement: { ...req, amount: "1" }, authorizationNonce: 0 });
    await expectRejected(pw, header, "amount_mismatch", calls);
  });

  it("rejects a payment to another recipient", async () => {
    const { pw, calls, req } = await setup();
    const header = await createPaymentHeader({
      account: newBuyer(),
      requirement: { ...req, payTo: "0x4444444444444444444444444444444444444444" },
      authorizationNonce: 0,
    });
    await expectRejected(pw, header, "recipient_mismatch", calls);
  });

  it("rejects a wrong facilitator", async () => {
    const { pw, calls, req } = await setup();
    const header = await createPaymentHeader({
      account: newBuyer(),
      requirement: { ...req, extra: { ...req.extra, facilitator: "0x5555555555555555555555555555555555555555" } },
      authorizationNonce: 0,
    });
    await expectRejected(pw, header, "facilitator_mismatch", calls);
  });

  it("rejects a tampered payload (signature no longer matches)", async () => {
    const { pw, calls, req } = await setup();
    const env = await signPayment({ account: newBuyer(), requirement: req, authorizationNonce: 0 });
    env.payload.nonce = (BigInt(env.payload.nonce) + 1n).toString();
    await expectRejected(pw, encodeHeader(env), "invalid_signature", calls);
  });

  it("rejects a payload claiming another payer", async () => {
    const { pw, calls, req } = await setup();
    const env = await signPayment({ account: newBuyer(), requirement: req, authorizationNonce: 0 });
    env.payload.from = newBuyer().address;
    await expectRejected(pw, encodeHeader(env), "invalid_signature", calls);
  });

  it("rejects an expired authorization", async () => {
    const { pw, calls, req } = await setup();
    const header = await createPaymentHeader({ account: newBuyer(), requirement: req, authorizationNonce: 0, now: 1_000_000 });
    await expectRejected(pw, header, "expired", calls);
  });

  it("rejects a deadline far in the future", async () => {
    const { pw, calls, req } = await setup();
    const header = await createPaymentHeader({
      account: newBuyer(),
      requirement: req,
      authorizationNonce: 0,
      now: Math.floor(Date.now() / 1000) + 10_000,
    });
    await expectRejected(pw, header, "deadline_too_far", calls);
  });

  it("rejects an EIP-7702 delegation to a non-Q402 contract", async () => {
    const { pw, calls, req } = await setup();
    const header = await createPaymentHeader({
      account: newBuyer(),
      requirement: { ...req, extra: { ...req.extra, implContract: "0x6666666666666666666666666666666666666666" } },
      authorizationNonce: 0,
    });
    await expectRejected(pw, header, "invalid_authorization", calls);
  });

  it("rejects an EIP-7702 authorization signed by someone else", async () => {
    const { pw, calls, req } = await setup();
    const payer = newBuyer();
    const env = await signPayment({ account: payer, requirement: req, authorizationNonce: 0 });
    const other = await signPayment({ account: privateKeyToAccount(generatePrivateKey()), requirement: req, authorizationNonce: 0 });
    env.payload.authorization = other.payload.authorization;
    await expectRejected(pw, encodeHeader(env), "invalid_authorization", calls);
  });

  it("rejects a token the route does not accept", async () => {
    const relay = mockRelay();
    const pw = createQ402Paywall(
      baseConfig({
        mode: "live",
        apiKey: API_KEY,
        tokens: ["USDC"],
        relay: new Q402RelayClient({ apiKey: API_KEY, fetch: relay.fetchMock as unknown as typeof fetch }),
      }),
    );
    const { accepts } = await challengeFor(pw);
    const req = accepts[0];
    const usdtReq = { ...req, asset: CHAINS.base.tokens.USDT.address };
    const header = await createPaymentHeader({ account: newBuyer(), requirement: usdtReq, authorizationNonce: 0 });
    await expectRejected(pw, header, "no_matching_requirement", relay.calls);
  });

  it("rejects another scheme", async () => {
    const { pw, calls, req } = await setup();
    const env = await signPayment({ account: newBuyer(), requirement: req, authorizationNonce: 0 });
    (env.accepted as any).scheme = "exact";
    await expectRejected(pw, encodeHeader(env), "unsupported_scheme", calls);
  });
});

describe("config validation", () => {
  it("requires an API key in live mode", () => {
    expect(() => createQ402Paywall(baseConfig({ mode: "live" }))).toThrow(/apiKey/);
  });
  it("rejects a bad payTo", () => {
    expect(() => createQ402Paywall(baseConfig({ payTo: "0x123" as never }))).toThrow(/payTo/);
  });
  it("rejects a bad price", () => {
    expect(() => createQ402Paywall(baseConfig({ routes: { "GET /x": { price: "-1" } } }))).toThrow(/price/);
    expect(() => createQ402Paywall(baseConfig({ routes: { "GET /x": { price: "0.0000001" } } }))).toThrow(/decimal places/);
  });
  it("rejects an unknown network", () => {
    expect(() => createQ402Paywall(baseConfig({ networks: ["solana" as never] }))).toThrow(/unsupported network/);
  });
  it("allows chain overrides", async () => {
    const impl = "0x7777777777777777777777777777777777777777";
    const pw = createQ402Paywall(baseConfig({ chainOverrides: { base: { implContract: impl } } }));
    const { accepts } = await challengeFor(pw);
    expect(pick(accepts, "base", "USDC").extra.implContract).toBe(impl);
  });
});
