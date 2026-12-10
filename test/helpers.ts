import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { vi } from "vitest";
import { createQ402Paywall } from "../src/paywall";
import type { PaywallConfig, Q402PaymentRequirement } from "../src/types";
import { decodeHeader } from "../src/encoding";

export const PAY_TO = "0x1111111111111111111111111111111111111111" as const;
export const FACILITATOR = "0x2222222222222222222222222222222222222222" as const;
export const API_KEY = "q402_test_unit";

/** Throwaway key generated per test run. Holds nothing, never touches a chain. */
export const newBuyer = () => privateKeyToAccount(generatePrivateKey());

export const baseConfig = (over: Partial<PaywallConfig> = {}): PaywallConfig => ({
  mode: "sandbox",
  payTo: PAY_TO,
  routes: { "GET /paid": { price: "0.01", description: "paid thing" } },
  ...over,
});

export const ok = () => new Response(JSON.stringify({ secret: 42 }), { headers: { "content-type": "application/json" } });

export async function challengeFor(pw: ReturnType<typeof createQ402Paywall>, url = "https://api.test/paid") {
  const res = await pw.handle(new Request(url), ok);
  const body = (await res.json()) as { accepts: Q402PaymentRequirement[] };
  return { res, accepts: body.accepts };
}

export const pick = (accepts: Q402PaymentRequirement[], chain: string, token: string) =>
  accepts.find((a) => a.extra.chain === chain && a.extra.token === token)!;

/** A mocked Q402 relay: answers /relay/info and /relay like the real API. */
export function mockRelay(opts: { status?: number; body?: Record<string, unknown>; throws?: boolean } = {}) {
  const calls: Array<{ url: string; body?: any }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/relay/info")) {
      calls.push({ url });
      return Response.json({ facilitator: FACILITATOR });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    if (opts.throws) throw new TypeError("network down");
    return Response.json(
      opts.body ?? {
        success: true,
        txHash: "0x" + "ab".repeat(32),
        chain: body?.chain,
        tokenAmount: "0.01",
        receiptId: "rct_test123",
        receiptUrl: "https://q402.quackai.ai/receipt/rct_test123",
      },
      { status: opts.status ?? 200 },
    );
  });
  return { fetchMock, calls };
}

export const settlementOf = (res: Response) => decodeHeader<Record<string, unknown>>(res.headers.get("PAYMENT-RESPONSE")!);
