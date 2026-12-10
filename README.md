# Q402 Edge Paywall

[![CI](https://github.com/pedieth/q402-edge-paywall/actions/workflows/ci.yml/badge.svg)](https://github.com/pedieth/q402-edge-paywall/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**x402 paywall middleware for Cloudflare Workers that settles gasless USDC and USDT payments on Base and BNB Chain through the [Q402](https://q402.quackai.ai) relay.**

> **Community project.** This is an independent open-source project. It is not built, endorsed, audited or maintained by Quack AI. "Q402" refers to Quack AI's public relay API, which this library calls. For the official SDK and MCP server see [quackai-org/q402-mcp](https://github.com/quackai-org/q402-mcp) and the [Q402 docs](https://q402.quackai.ai/docs).

---

## What it does

Put a price on any route of a Worker. Unpaid requests get an HTTP `402 Payment Required` with machine-readable payment options. A client (usually an AI agent) signs one gasless authorization, retries, and gets the response along with a settlement receipt in the headers.

```
agent                         Worker + q402 paywall                   Q402 relay
  │  GET /api/quote                 │                                     │
  │ ───────────────────────────────▶│                                     │
  │  402 + PAYMENT-REQUIRED         │  (facilitator from /api/relay/info) │
  │ ◀───────────────────────────────│                                     │
  │  sign EIP-712 + EIP-7702        │                                     │
  │  GET + PAYMENT-SIGNATURE        │                                     │
  │ ───────────────────────────────▶│ verify sig, amount, payee,          │
  │                                 │ deadline, nonce (replay)            │
  │                                 │  POST /api/relay ──────────────────▶│ Type-4 tx, relayer pays gas
  │                                 │ ◀──────────── txHash + receiptId ───│
  │  200 + PAYMENT-RESPONSE,        │                                     │
  │  X-Q402-Tx-Hash, Receipt-Id     │                                     │
  │ ◀───────────────────────────────│                                     │
```

- **Protect any route** by `METHOD /path` with `:params` and `*` wildcards.
- **x402-shaped challenge**: `402` body plus `PAYMENT-REQUIRED` header (x402 v2), with `maxAmountRequired` for v1 clients.
- **Base and BNB Chain, USDC and USDT**, all four by default, each narrowed per route.
- **Verifies before it settles**: exact amount, recipient, token, facilitator, deadline window, EIP-712 witness signature, EIP-7702 delegation target and signer.
- **Replay protection** using memory, Workers KV, or a Durable Object (strict).
- **Settles before serving**: if the relay fails, the handler never runs.
- **Receipts in headers**: `PAYMENT-RESPONSE` / `X-PAYMENT-RESPONSE` (base64 JSON), `X-Q402-Tx-Hash`, `X-Q402-Receipt-Id`, `X-Q402-Receipt-Url`, `X-Q402-Network`, `X-Q402-Mode`.
- **Sandbox mode** runs the whole loop offline: no API key, no funds, no relay calls.
- **Buyer helper** (`q402Fetch`) with a required per-request price cap, a recipient allowlist and chain/token preference.
- **Discovery manifest** at `/.well-known/x402`.

## Why

Standard x402 `exact` payments rely on EIP-3009 `transferWithAuthorization`. Native USDC on Base has it. USDT on Base and BNB Chain, and USDC on BNB Chain, generally do not, so a plain x402 seller can't take them. Q402 settles plain ERC-20 transfers through an EIP-7702 delegation and pays the gas from the seller's relay plan. That means:

- agents can pay per request in **USDT or USDC on Base and BNB Chain**, and
- neither the agent nor the seller needs native gas tokens.

This library connects the x402 request/response pattern to the Q402 relay, so a Worker can charge for API calls in a few lines of code.

## Install

```bash
npm install @pedieth/q402-edge-paywall viem hono
```

> The package isn't on npm yet. Until it is, install from GitHub: `npm install github:pedieth/q402-edge-paywall`. `hono` is only needed for the Hono adapter.

## Quick start (Hono)

```ts
import { Hono } from "hono";
import { q402Paywall } from "@pedieth/q402-edge-paywall/hono";

type Env = { Q402_MODE: "sandbox" | "live"; Q402_API_KEY?: string; Q402_PAY_TO: `0x${string}` };
const app = new Hono<{ Bindings: Env }>();

app.use(
  "*",
  q402Paywall((c) => ({
    mode: c.env.Q402_MODE,            // "sandbox" | "live"
    apiKey: c.env.Q402_API_KEY,       // Worker secret, live mode only
    payTo: c.env.Q402_PAY_TO,         // your wallet
    routes: {
      "GET /api/quote": { price: "0.01", description: "A random quote" },
      "POST /api/summarize": { price: "0.05", networks: ["base"], tokens: ["USDC"] },
    },
  })),
);

app.get("/api/quote", (c) => c.json({ text: "Well done is better than well said." }));
export default app;
```

### Without a framework

```ts
import { withQ402Paywall } from "@pedieth/q402-edge-paywall";

export default withQ402Paywall(
  (env: Env) => ({ mode: env.Q402_MODE, apiKey: env.Q402_API_KEY, payTo: env.Q402_PAY_TO,
                   routes: { "GET /report": { price: "0.25" } } }),
  async () => new Response("paid content"),
);
```

`createQ402Paywall(config).handle(request, next)` is the core API if you need to plug it into anything else.

## Configuration

| Option | Type | Default | Notes |
|---|---|---|---|
| `mode` | `"sandbox" \| "live"` | required | See [Sandbox vs live](#sandbox-vs-live). |
| `payTo` | address | required | Wallet that receives payments. |
| `routes` | `Record<"METHOD /path", RoutePricing>` | required | First match wins. `* /path` matches every method; `GET` also covers `HEAD`. |
| `apiKey` | string | none | Q402 key. Required in live mode. Store it with `wrangler secret put`. |
| `networks` | `("base" \| "bnb")[]` | both | Default networks for every route. |
| `tokens` | `("USDC" \| "USDT")[]` | both | Default tokens for every route. |
| `maxTimeoutSeconds` | number | `300` | Longest validity for a signed authorization. |
| `nonceStore` | `NonceStore` | in-memory | Use `DurableObjectNonceStore` or `KVNonceStore` in production. |
| `relayBaseUrl` | string | `https://q402.quackai.ai/api` | |
| `relay` | `RelayClient` | auto | Inject a custom or mocked relay. |
| `discoveryPath` | string \| false | `/.well-known/x402` | Free JSON manifest of priced routes. |
| `chainOverrides` | object | none | Patch chain metadata (e.g. a rotated implementation contract). |
| `onSettled` | function | none | Called after settlement and before your handler, for logging or a ledger. |

`RoutePricing`:

| Field | Notes |
|---|---|
| `price` | USD decimal string, e.g. `"0.01"`. Charged 1:1 in USDC/USDT and converted to each token's decimals (6 on Base, 18 on BNB Chain). |
| `description`, `mimeType` | Shown in the 402 challenge. |
| `networks`, `tokens`, `payTo` | Per-route overrides. |
| `validate(request)` | Runs **before** any charge. Return a `Response` (e.g. 400) to reject bad input without taking payment. |

Supported assets (from the Q402 docs and the Q402 MCP client):

| Network | Chain ID | USDC | USDT |
|---|---|---|---|
| Base (`eip155:8453`) | 8453 | `0x8335…2913` (6 dp) | `0xfde4…9bb2` (6 dp) |
| BNB Chain (`eip155:56`) | 56 | `0x8AC7…580d` (18 dp) | `0x55d3…7955` (18 dp) |

Full addresses and Q402 implementation contracts are in [`src/chains.ts`](src/chains.ts).

### Replay protection

| Store | Guarantee | Use for |
|---|---|---|
| `MemoryNonceStore` | per isolate | tests, sandbox |
| `KVNonceStore(env.KV)` | eventually consistent | low-value endpoints (the on-chain nonce check still stops a double settlement) |
| `DurableObjectNonceStore(env.NONCES)` | strictly atomic, sharded per payer | production |

For the Durable Object store, re-export the class from your Worker entry and bind it (see [`wrangler.toml`](wrangler.toml)):

```ts
export { Q402NonceDurableObject } from "@pedieth/q402-edge-paywall";
```

## The `q402` payment scheme

The 402 response lists one `accepts` entry per network and token:

```json
{
  "scheme": "q402",
  "network": "eip155:56",
  "amount": "10000000000000000",
  "maxAmountRequired": "10000000000000000",
  "asset": "0x55d398326f99059fF775485246999027B3197955",
  "payTo": "0x…",
  "maxTimeoutSeconds": 300,
  "extra": {
    "token": "USDT", "decimals": 18, "chain": "bnb", "chainId": 56,
    "facilitator": "0x… (from GET /api/relay/info)",
    "implContract": "0x6cF4aD62C208b6494a55a1494D497713ba013dFa",
    "eip712Domain": { "name": "Q402 BNB Chain", "version": "1", "chainId": 56, "verifyingContract": "payer" },
    "relay": "q402", "mode": "live"
  }
}
```

The client sends `PAYMENT-SIGNATURE` (or v1 `X-PAYMENT`) as base64 JSON:

```json
{
  "x402Version": 2,
  "accepted": { "...": "the chosen requirement" },
  "payload": {
    "from": "0xPayer", "to": "0xPayTo", "token": "0xAsset", "amount": "10000000000000000",
    "nonce": "<random uint256>", "deadline": 1765400000, "facilitator": "0xRelayer",
    "witnessSig": "0x… EIP-712 TransferAuthorization",
    "authorization": { "chainId": 56, "address": "0xImpl", "nonce": 0, "yParity": 0, "r": "0x…", "s": "0x…" }
  }
}
```

`witnessSig` signs the Q402 `TransferAuthorization(owner, facilitator, token, recipient, amount, nonce, deadline)` with domain `{ name, version: "1", chainId, verifyingContract: <payer EOA> }`. `authorization` is the EIP-7702 tuple delegating the payer EOA to the Q402 implementation contract. The paywall forwards both to `POST /api/relay` with the seller's API key.

### Paying from an agent

```ts
import { privateKeyToAccount } from "viem/accounts";
import { q402Fetch } from "@pedieth/q402-edge-paywall/client";

const account = privateKeyToAccount(process.env.AGENT_KEY as `0x${string}`); // dedicated low-balance wallet
const { response, paid } = await q402Fetch("https://your-worker.dev/api/quote", undefined, {
  account,
  maxPrice: "0.05",                                  // refuses anything more expensive
  allowedPayTo: ["0xYourSellerWallet"],               // refuses other recipients
  prefer: [{ chain: "bnb", token: "USDT" }, { chain: "base", token: "USDC" }],
  getAuthorizationNonce: async (chainId) => /* eth_getTransactionCount(account) on chainId */ 0,
});
console.log(response.headers.get("X-Q402-Receipt-Url"));
```

Signing an EIP-7702 authorization needs a local key. Most browser wallets don't expose it yet, so the client targets agents and servers. Use a separate wallet that holds only what the agent may spend.

## Sandbox vs live

| | `mode: "sandbox"` | `mode: "live"` + `q402_test_*` key | `mode: "live"` + `q402_live_*` key |
|---|---|---|---|
| API key needed | no | Q402 sandbox key | Q402 trial or paid key |
| Calls the relay | **never** | yes | yes |
| Signature and payload checks | full | full | full |
| Funds move | **no** | no (relay simulates) | **yes, real stablecoins** |
| Receipt headers | `rct_sandbox_…`, fake tx hash, `X-Q402-Mode: sandbox` | relay sandbox result | real `txHash`, Trust Receipt URL |

Sandbox is the default in the demo. It's what the tests and CI use. Switching to live is deliberate: set `Q402_MODE = "live"`, point `Q402_PAY_TO` at your own wallet (the demo refuses its placeholder address in live mode), and add the key as a secret.

In live mode, gas is sponsored according to your Q402 plan, but every payment still moves real stablecoins from the buyer to `payTo`.

## Run the demo

The demo Worker in [`examples/quote-api`](examples/quote-api) sells:

| Route | Price |
|---|---|
| `GET /api/quote` | $0.01 |
| `GET /api/quote/:id` | $0.01 |
| `GET /api/weather?lat=&lon=` | $0.02 (data from Open-Meteo; bad input is rejected before payment) |
| `GET /`, `GET /.well-known/x402` | free |

```bash
git clone https://github.com/pedieth/q402-edge-paywall && cd q402-edge-paywall
npm install
npm run dev              # wrangler dev on http://127.0.0.1:8787 (sandbox)
npm run demo:buyer       # in a second terminal: pays with a throwaway key
```

Output:

```
GET /api/quote without payment -> HTTP 402
paid with USDT on base -> HTTP 200
body: { id: 9, text: 'The only way to do great work is to love what you do.', author: 'Steve Jobs' }
PAYMENT-RESPONSE: { success: true, transaction: '0xaa7f…', network: 'eip155:8453', payer: '0xEF90…', receiptId: 'rct_sandbox_…', sandbox: true }
```

## Deploy with wrangler

```bash
npx wrangler login
npm run build:worker                     # dry run: bundles and checks bindings, uploads nothing
npx wrangler deploy                      # sandbox mode, as configured in wrangler.toml
```

To go live:

```bash
# 1. wrangler.toml: Q402_MODE = "live", Q402_PAY_TO = "<your wallet>"
# 2. store the key as a secret (never in wrangler.toml or git)
npx wrangler secret put Q402_API_KEY
npx wrangler deploy
```

## Development

```bash
npm test            # vitest, mocked relay, no network
npm run typecheck
npm run build       # library -> dist/
npm run ci          # everything CI runs
```

The test suite (50 tests) covers: challenge shape and per-chain decimals, the sandbox round trip, x402 v1 and v2 headers, the exact `/api/relay` request body against a mocked relay, receipt headers, facilitator caching, replay rejection, underpayment, wrong recipient, wrong facilitator, tampered payloads, impersonated payers, expired or too-distant deadlines, EIP-7702 delegation to a foreign contract or by a foreign signer, relay 400/402/429/500, non-success, and network errors (handler never runs), config validation, route matching, all three nonce stores, the Hono demo app end to end, buyer price caps and allowlists, and the plain Worker wrapper.

## Security notes and limits

- **Settle-then-serve.** Payment settles before your handler runs. If your handler then fails, the buyer has paid. Use `validate` to reject bad input before charging, and keep paid handlers simple.
- **Use a strict nonce store in production.** Use the Durable Object store. The in-memory default is per isolate.
- **API key.** The Q402 key is tied to your relay plan and gas. Keep it in a Worker secret.
- **Implementation contracts.** Addresses come from the public Q402 docs and the Q402 MCP client. For Base the two sources list different implementation contracts. This library defaults to the one the current MCP client uses (`0xcb1C…142E`), and you can override it with `chainOverrides`. Check against the [Q402 docs](https://q402.quackai.ai/docs) before going live.
- **Not audited.** Review the code before putting meaningful value behind it.

## Roadmap

- Verify Q402 `relay.success` webhooks and keep a D1 sales ledger
- Optional standard x402 `exact` (EIP-3009) option for Base USDC alongside `q402`
- MCP tool wrapper around `q402Fetch`
- npm release

## License

[MIT](LICENSE). Community project, not affiliated with Quack AI. "Q402" and "Quack AI" are used only to describe the API this library talks to.
