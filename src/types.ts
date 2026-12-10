import type { ChainInfo, ChainKey, TokenSymbol } from "./chains.js";
import type { NonceStore } from "./nonce-store.js";
import type { RelayClient } from "./relay.js";

export type Hex = `0x${string}`;

/** "sandbox" never touches the network and never moves funds. "live" calls the Q402 relay. */
export type PaywallMode = "sandbox" | "live";

export interface RoutePricing {
  /** Price in USD as a decimal string, e.g. "0.01". Charged 1:1 in USDC or USDT. */
  price: string;
  /** Human readable description returned in the 402 challenge. */
  description?: string;
  /** MIME type of the protected resource. Defaults to application/json. */
  mimeType?: string;
  /** Networks accepted on this route. Defaults to the paywall-wide `networks`. */
  networks?: ChainKey[];
  /** Tokens accepted on this route. Defaults to the paywall-wide `tokens`. */
  tokens?: TokenSymbol[];
  /** Overrides the paywall-wide `payTo` for this route. */
  payTo?: Hex;
  /**
   * Optional pre-check that runs before any payment is requested or settled.
   * Return a Response (e.g. 400 for a bad query) to reject the request
   * without charging; return undefined to continue.
   */
  validate?: (request: Request) => Response | undefined | Promise<Response | undefined>;
}

/**
 * Routes are keyed by "METHOD /path". Paths support `:param` segments and a
 * trailing `*` wildcard. Use "* /path" to match every method.
 */
export type RouteTable = Record<string, RoutePricing>;

export interface PaywallConfig {
  mode: PaywallMode;
  /** Seller wallet that receives the stablecoins. */
  payTo: Hex;
  routes: RouteTable;
  /** Q402 API key (q402_live_* or q402_test_*). Required in live mode. Keep it in a Worker secret. */
  apiKey?: string;
  /** Default networks for every route. Defaults to ["base", "bnb"]. */
  networks?: ChainKey[];
  /** Default tokens for every route. Defaults to ["USDC", "USDT"]. */
  tokens?: TokenSymbol[];
  /** How long a signed authorization may be valid for. Defaults to 300 seconds. */
  maxTimeoutSeconds?: number;
  /** Q402 API base URL. Defaults to https://q402.quackai.ai/api */
  relayBaseUrl?: string;
  /** Replay protection store. Defaults to an in-memory store (fine for tests, not for production). */
  nonceStore?: NonceStore;
  /** Swap in a custom relay client (tests, a self-hosted relay). */
  relay?: RelayClient;
  /** Serve a free discovery manifest at this path. Defaults to "/.well-known/x402". Set false to disable. */
  discoveryPath?: string | false;
  /** Patch chain metadata, e.g. if Q402 rotates an implementation contract. */
  chainOverrides?: Partial<Record<ChainKey, Partial<Omit<ChainInfo, "key" | "tokens">>>>;
  /** Called after a payment settles, before the protected handler runs. */
  onSettled?: (event: SettlementEvent) => void | Promise<void>;
  /** Clock override for tests (seconds since epoch). */
  now?: () => number;
}

/** One entry of the x402 `accepts` array, using the `q402` scheme. */
export interface Q402PaymentRequirement {
  scheme: "q402";
  network: `eip155:${number}`;
  /** Atomic token amount, as a decimal string. */
  amount: string;
  /** x402 v1 name for the same value. */
  maxAmountRequired: string;
  asset: Hex;
  payTo: Hex;
  resource: string;
  description: string;
  mimeType: string;
  maxTimeoutSeconds: number;
  extra: {
    token: TokenSymbol;
    decimals: number;
    chain: ChainKey;
    chainId: number;
    facilitator: Hex;
    implContract: Hex;
    eip712Domain: { name: string; version: "1"; chainId: number; verifyingContract: "payer" };
    relay: "q402";
    mode: PaywallMode;
  };
}

export interface PaymentRequired {
  x402Version: 2;
  error?: string;
  resource: { url: string; description: string; mimeType: string };
  accepts: Q402PaymentRequirement[];
}

/** EIP-7702 authorization tuple, as the Q402 relay expects it. */
export interface Eip7702Authorization {
  chainId: number;
  address: Hex;
  nonce: number;
  yParity: number;
  r: Hex;
  s: Hex;
}

/** The scheme-specific payload a buyer sends for the `q402` scheme. */
export interface Q402Payload {
  /** Payer EOA (the TransferAuthorization `owner`). */
  from: Hex;
  to: Hex;
  token: Hex;
  amount: string;
  /** uint256 random nonce as a decimal string. */
  nonce: string;
  /** Unix seconds. */
  deadline: number;
  facilitator: Hex;
  witnessSig: Hex;
  authorization: Eip7702Authorization;
}

/** What arrives in PAYMENT-SIGNATURE (v2) or X-PAYMENT (v1), base64-encoded JSON. */
export interface PaymentPayloadEnvelope {
  x402Version: 1 | 2;
  scheme?: string;
  network?: string;
  accepted?: Partial<Q402PaymentRequirement>;
  payload: Q402Payload;
}

export interface RelayResult {
  success: boolean;
  txHash: Hex;
  chain: ChainKey;
  receiptId?: string;
  receiptUrl?: string;
  blockNumber?: string;
  sandbox: boolean;
  raw?: unknown;
}

export interface SettlementEvent {
  route: string;
  requirement: Q402PaymentRequirement;
  payer: Hex;
  result: RelayResult;
}

export interface ResolvedRoute {
  key: string;
  pricing: RoutePricing;
}

export type { ChainKey, TokenSymbol, NonceStore, RelayClient };
