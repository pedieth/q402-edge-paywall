import { getAddress, type LocalAccount } from "viem";
import { toAtomic, type ChainKey, type TokenSymbol } from "./chains.js";
import { decodeHeader, encodeHeader } from "./encoding.js";
import { HEADERS } from "./paywall.js";
import type { Hex, PaymentPayloadEnvelope, PaymentRequired, Q402PaymentRequirement } from "./types.js";
import { TRANSFER_AUTHORIZATION_TYPES } from "./verify.js";

/**
 * Buyer side helpers: turn a 402 challenge into a signed `q402` payment.
 *
 * Signing needs a local key (viem `LocalAccount`), because most browser
 * wallets do not expose raw EIP-7702 authorization signing. Use a dedicated
 * low-balance wallet for agents, never a main wallet.
 */

export interface SignPaymentOptions {
  account: LocalAccount;
  requirement: Q402PaymentRequirement;
  /**
   * The payer's current account nonce on that chain (eth_getTransactionCount),
   * used by the EIP-7702 authorization. Sandbox mode accepts any value.
   */
  authorizationNonce: number;
  /** Override the random uint256 payment nonce (tests). */
  nonce?: bigint;
  /** Seconds since epoch. */
  now?: number;
  x402Version?: 1 | 2;
}

function randomUint256(): bigint {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return BigInt("0x" + [...b].map((x) => x.toString(16).padStart(2, "0")).join(""));
}

export async function signPayment(opts: SignPaymentOptions): Promise<PaymentPayloadEnvelope> {
  const { account, requirement: req } = opts;
  if (!account.signAuthorization) throw new Error("account cannot sign EIP-7702 authorizations; use a viem local account");
  const owner = getAddress(account.address);
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const deadline = now + Math.min(req.maxTimeoutSeconds, 600) - 5;
  const nonce = opts.nonce ?? randomUint256();

  const witnessSig = await account.signTypedData({
    domain: { name: req.extra.eip712Domain.name, version: "1", chainId: req.extra.chainId, verifyingContract: owner },
    types: TRANSFER_AUTHORIZATION_TYPES,
    primaryType: "TransferAuthorization",
    message: {
      owner,
      facilitator: getAddress(req.extra.facilitator),
      token: getAddress(req.asset),
      recipient: getAddress(req.payTo),
      amount: BigInt(req.amount),
      nonce,
      deadline: BigInt(deadline),
    },
  });

  const signed = await account.signAuthorization({
    chainId: req.extra.chainId,
    address: getAddress(req.extra.implContract),
    nonce: opts.authorizationNonce,
  });

  const payload = {
    from: owner,
    to: getAddress(req.payTo),
    token: getAddress(req.asset),
    amount: req.amount,
    nonce: nonce.toString(),
    deadline,
    facilitator: getAddress(req.extra.facilitator),
    witnessSig,
    authorization: {
      chainId: req.extra.chainId,
      address: getAddress(req.extra.implContract),
      nonce: opts.authorizationNonce,
      yParity: signed.yParity ?? (signed.v === 28n ? 1 : 0),
      r: signed.r,
      s: signed.s,
    },
  };

  return (opts.x402Version ?? 2) === 2
    ? { x402Version: 2, accepted: req, payload }
    : { x402Version: 1, scheme: "q402", network: req.network, payload };
}

export async function createPaymentHeader(opts: SignPaymentOptions): Promise<string> {
  return encodeHeader(await signPayment(opts));
}

export interface Q402FetchOptions {
  account: LocalAccount;
  /** Most the buyer will pay for one request, in USD ("0.05"). Required: there is no unlimited default. */
  maxPrice: string;
  /** Only pay these recipients. Omit to allow any recipient (not recommended for agents). */
  allowedPayTo?: Hex[];
  /** Preference order; the first offered match wins. Defaults to whatever the server lists first. */
  prefer?: Array<{ chain: ChainKey; token: TokenSymbol }>;
  /** Returns the payer's account nonce on a chain. Sandbox servers accept 0. */
  getAuthorizationNonce?: (chainId: number) => Promise<number>;
  fetch?: typeof fetch;
}

export interface Q402FetchResult {
  response: Response;
  paid?: { requirement: Q402PaymentRequirement; settlement?: Record<string, unknown> };
}

/** Fetch that pays a `q402` 402 challenge once, within the caps given, and retries. */
export async function q402Fetch(input: string | URL, init: RequestInit | undefined, opts: Q402FetchOptions): Promise<Q402FetchResult> {
  const doFetch = opts.fetch ?? fetch;
  const first = await doFetch(input, init);
  if (first.status !== 402) return { response: first };

  const header = first.headers.get(HEADERS.paymentRequired);
  const challenge: PaymentRequired = header ? decodeHeader(header) : await first.json();
  let options = (challenge.accepts ?? []).filter((a) => a.scheme === "q402");
  if (opts.allowedPayTo) {
    const allowed = new Set(opts.allowedPayTo.map((a) => a.toLowerCase()));
    options = options.filter((o) => allowed.has(o.payTo.toLowerCase()));
  }
  options = options.filter((o) => BigInt(o.amount) <= toAtomic(opts.maxPrice, o.extra.decimals));
  if (opts.prefer) {
    const rank = (o: Q402PaymentRequirement) => {
      const i = opts.prefer!.findIndex((p) => p.chain === o.extra.chain && p.token === o.extra.token);
      return i === -1 ? Infinity : i;
    };
    options = options.filter((o) => rank(o) !== Infinity).sort((a, b) => rank(a) - rank(b));
  }
  const requirement = options[0];
  if (!requirement) throw new Error("no q402 payment option fits maxPrice / allowedPayTo / prefer");

  const authorizationNonce = opts.getAuthorizationNonce ? await opts.getAuthorizationNonce(requirement.extra.chainId) : 0;
  const paymentHeader = await createPaymentHeader({ account: opts.account, requirement, authorizationNonce });
  const headers = new Headers(init?.headers);
  headers.set(HEADERS.paymentSignature, paymentHeader);
  const response = await doFetch(input, { ...init, headers });
  const settled = response.headers.get(HEADERS.paymentResponse);
  return { response, paid: { requirement, settlement: settled ? decodeHeader(settled) : undefined } };
}
