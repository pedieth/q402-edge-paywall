import { getAddress, isAddress } from "viem";
import { CHAINS, type ChainInfo, type ChainKey, SUPPORTED_CHAINS, SUPPORTED_TOKENS, type TokenSymbol, toAtomic } from "./chains.js";
import { decodeHeader, encodeHeader } from "./encoding.js";
import { MemoryNonceStore, type NonceStore } from "./nonce-store.js";
import { Q402RelayClient, RelayError, type RelayClient, SandboxRelayClient } from "./relay.js";
import { matchRoute } from "./routes.js";
import type {
  Hex,
  PaymentPayloadEnvelope,
  PaymentRequired,
  PaywallConfig,
  Q402PaymentRequirement,
  RelayResult,
  ResolvedRoute,
} from "./types.js";
import { PaymentVerificationError, verifyPayment } from "./verify.js";

export const HEADERS = {
  /** x402 v2: challenge, base64 JSON PaymentRequired. */
  paymentRequired: "PAYMENT-REQUIRED",
  /** x402 v2: buyer payment, base64 JSON. */
  paymentSignature: "PAYMENT-SIGNATURE",
  /** x402 v2: settlement result, base64 JSON. */
  paymentResponse: "PAYMENT-RESPONSE",
  /** x402 v1 equivalents. */
  xPayment: "X-PAYMENT",
  xPaymentResponse: "X-PAYMENT-RESPONSE",
  txHash: "X-Q402-Tx-Hash",
  receiptId: "X-Q402-Receipt-Id",
  receiptUrl: "X-Q402-Receipt-Url",
  network: "X-Q402-Network",
  mode: "X-Q402-Mode",
} as const;

export type Next = () => Response | Promise<Response>;

export interface Q402Paywall {
  readonly mode: "sandbox" | "live";
  readonly relay: RelayClient;
  /** Run the paywall for one request. Calls `next` only after a payment settles (or for unpriced routes). */
  handle(request: Request, next: Next): Promise<Response>;
  /** Build the 402 payment requirements for a priced request, or undefined when the route is free. */
  requirementsFor(request: Request): Promise<Q402PaymentRequirement[] | undefined>;
}

function resolveChains(overrides: PaywallConfig["chainOverrides"]): Record<ChainKey, ChainInfo> {
  const out = { ...CHAINS };
  for (const key of Object.keys(overrides ?? {}) as ChainKey[]) {
    out[key] = { ...CHAINS[key], ...overrides![key] } as ChainInfo;
  }
  return out;
}

function validateConfig(config: PaywallConfig, chains: Record<ChainKey, ChainInfo>) {
  if (config.mode !== "sandbox" && config.mode !== "live") throw new Error(`mode must be "sandbox" or "live"`);
  if (!isAddress(config.payTo, { strict: false })) throw new Error("payTo must be an EVM address");
  if (config.mode === "live" && !config.relay && !config.apiKey) {
    throw new Error("live mode needs apiKey (store it with `wrangler secret put Q402_API_KEY`)");
  }
  if (!config.routes || Object.keys(config.routes).length === 0) throw new Error("routes must price at least one route");
  for (const [key, r] of Object.entries(config.routes)) {
    for (const n of r.networks ?? config.networks ?? SUPPORTED_CHAINS) {
      if (!chains[n]) throw new Error(`route "${key}": unsupported network "${n}"`);
      for (const t of r.tokens ?? config.tokens ?? SUPPORTED_TOKENS) {
        if (!chains[n].tokens[t]) throw new Error(`route "${key}": token ${t} is not supported on ${n}`);
        toAtomic(r.price, chains[n].tokens[t].decimals);
      }
    }
    if (r.payTo && !isAddress(r.payTo, { strict: false })) throw new Error(`route "${key}": payTo must be an address`);
  }
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

export function createQ402Paywall(config: PaywallConfig): Q402Paywall {
  const chains = resolveChains(config.chainOverrides);
  validateConfig(config, chains);

  const now = config.now ?? (() => Math.floor(Date.now() / 1000));
  const maxTimeoutSeconds = config.maxTimeoutSeconds ?? 300;
  const nonceStore: NonceStore = config.nonceStore ?? new MemoryNonceStore(now);
  const relay: RelayClient =
    config.relay ??
    (config.mode === "live"
      ? new Q402RelayClient({ apiKey: config.apiKey!, baseUrl: config.relayBaseUrl })
      : new SandboxRelayClient());
  const discoveryPath = config.discoveryPath === undefined ? "/.well-known/x402" : config.discoveryPath;

  function buildRequirements(route: ResolvedRoute, url: URL, facilitator: Hex): Q402PaymentRequirement[] {
    const p = route.pricing;
    const payTo = getAddress(p.payTo ?? config.payTo);
    const out: Q402PaymentRequirement[] = [];
    for (const n of p.networks ?? config.networks ?? SUPPORTED_CHAINS) {
      const chain = chains[n];
      for (const t of (p.tokens ?? config.tokens ?? SUPPORTED_TOKENS) as TokenSymbol[]) {
        const token = chain.tokens[t];
        const amount = toAtomic(p.price, token.decimals).toString();
        out.push({
          scheme: "q402",
          network: chain.network,
          amount,
          maxAmountRequired: amount,
          asset: token.address,
          payTo,
          resource: url.toString(),
          description: p.description ?? `Paid access to ${route.key}`,
          mimeType: p.mimeType ?? "application/json",
          maxTimeoutSeconds,
          extra: {
            token: t,
            decimals: token.decimals,
            chain: chain.key,
            chainId: chain.chainId,
            facilitator,
            implContract: chain.implContract,
            eip712Domain: { name: chain.domainName, version: "1", chainId: chain.chainId, verifyingContract: "payer" },
            relay: "q402",
            mode: relay.mode,
          },
        });
      }
    }
    return out;
  }

  function challenge(route: ResolvedRoute, url: URL, accepts: Q402PaymentRequirement[], error?: string): Response {
    const body: PaymentRequired = {
      x402Version: 2,
      ...(error ? { error } : {}),
      resource: {
        url: url.toString(),
        description: route.pricing.description ?? `Paid access to ${route.key}`,
        mimeType: route.pricing.mimeType ?? "application/json",
      },
      accepts,
    };
    return json(body, 402, {
      [HEADERS.paymentRequired]: encodeHeader(body),
      "Access-Control-Expose-Headers": HEADERS.paymentRequired,
    });
  }

  function discovery(url: URL): Response {
    return json(
      {
        x402Version: 2,
        relay: "q402",
        mode: relay.mode,
        resources: Object.entries(config.routes).map(([key, r]) => ({
          route: key,
          price: r.price,
          currency: "USD",
          description: r.description,
          networks: (r.networks ?? config.networks ?? SUPPORTED_CHAINS).map((n) => chains[n].network),
          tokens: r.tokens ?? config.tokens ?? SUPPORTED_TOKENS,
        })),
        origin: url.origin,
      },
      200,
    );
  }

  function withReceipt(res: Response, req: Q402PaymentRequirement, payer: Hex, result: RelayResult): Response {
    const out = new Response(res.body, res);
    const settlement = {
      success: true,
      transaction: result.txHash,
      network: req.network,
      payer,
      receiptId: result.receiptId,
      receiptUrl: result.receiptUrl,
      sandbox: result.sandbox,
    };
    const encoded = encodeHeader(settlement);
    out.headers.set(HEADERS.paymentResponse, encoded);
    out.headers.set(HEADERS.xPaymentResponse, encoded);
    out.headers.set(HEADERS.txHash, result.txHash);
    out.headers.set(HEADERS.network, req.network);
    out.headers.set(HEADERS.mode, result.sandbox ? "sandbox" : "live");
    if (result.receiptId) out.headers.set(HEADERS.receiptId, result.receiptId);
    if (result.receiptUrl) out.headers.set(HEADERS.receiptUrl, result.receiptUrl);
    out.headers.set(
      "Access-Control-Expose-Headers",
      [HEADERS.paymentResponse, HEADERS.xPaymentResponse, HEADERS.txHash, HEADERS.receiptId, HEADERS.receiptUrl, HEADERS.network, HEADERS.mode].join(", "),
    );
    out.headers.set("Cache-Control", "no-store");
    return out;
  }

  async function requirementsFor(request: Request) {
    const url = new URL(request.url);
    const route = matchRoute(config.routes, request.method, url.pathname);
    if (!route) return undefined;
    return buildRequirements(route, url, await relay.getFacilitator());
  }

  async function handle(request: Request, next: Next): Promise<Response> {
    const url = new URL(request.url);
    if (discoveryPath && url.pathname === discoveryPath && request.method === "GET") return discovery(url);

    const route = matchRoute(config.routes, request.method, url.pathname);
    if (!route) return next();

    if (route.pricing.validate) {
      const rejected = await route.pricing.validate(request);
      if (rejected) return rejected;
    }

    let facilitator: Hex;
    try {
      facilitator = await relay.getFacilitator();
    } catch (e) {
      return json({ error: "payment_unavailable", message: e instanceof Error ? e.message : String(e) }, 503);
    }
    const accepts = buildRequirements(route, url, facilitator);

    const header = request.headers.get(HEADERS.paymentSignature) ?? request.headers.get(HEADERS.xPayment);
    if (!header) return challenge(route, url, accepts);

    let envelope: PaymentPayloadEnvelope;
    try {
      envelope = decodeHeader<PaymentPayloadEnvelope>(header);
    } catch {
      return challenge(route, url, accepts, "invalid_payload: payment header is not base64 JSON");
    }

    let verified: Awaited<ReturnType<typeof verifyPayment>>;
    try {
      verified = await verifyPayment(envelope, accepts, { now: now(), chains });
    } catch (e) {
      if (e instanceof PaymentVerificationError) return challenge(route, url, accepts, `${e.code}: ${e.message}`);
      throw e;
    }
    const { requirement, payload, chain } = verified;
    const payer = getAddress(payload.from);

    const ttl = Math.max(60, payload.deadline - now() + 60);
    const fresh = await nonceStore.reserve(`${chain.key}:${payer.toLowerCase()}:${payload.nonce}`, ttl);
    if (!fresh) return challenge(route, url, accepts, "nonce_already_used: this signed payment was already submitted");

    let result: RelayResult;
    try {
      result = await relay.settle({
        chain: chain.key,
        token: requirement.extra.token,
        from: payer,
        to: getAddress(payload.to),
        amount: payload.amount,
        deadline: payload.deadline,
        nonce: payload.nonce,
        witnessSig: payload.witnessSig,
        authorization: payload.authorization,
        facilitator: getAddress(payload.facilitator),
      });
    } catch (e) {
      const err = e instanceof RelayError ? e : new RelayError(e instanceof Error ? e.message : String(e), 502);
      // 400: the payment itself was refused (balance, signature, deadline). The buyer can fix it.
      if (err.status === 400) return challenge(route, url, accepts, `settlement_failed: ${err.message}`);
      // Anything else is on the seller or relay side (key, credits, gas tank, outage). Never serve.
      return json({ error: "settlement_unavailable", message: err.message, code: err.code }, err.status === 429 ? 429 : 503);
    }

    await config.onSettled?.({ route: route.key, requirement, payer, result });
    const res = await next();
    return withReceipt(res, requirement, payer, result);
  }

  return { mode: relay.mode, relay, handle, requirementsFor };
}
