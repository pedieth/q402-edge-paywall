import { getAddress, isAddress, verifyTypedData } from "viem";
import { recoverAuthorizationAddress } from "viem/utils";
import type { ChainInfo } from "./chains.js";
import { chainByNetwork } from "./chains.js";
import type { Hex, PaymentPayloadEnvelope, Q402Payload, Q402PaymentRequirement } from "./types.js";

export const TRANSFER_AUTHORIZATION_TYPES = {
  TransferAuthorization: [
    { name: "owner", type: "address" },
    { name: "facilitator", type: "address" },
    { name: "token", type: "address" },
    { name: "recipient", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export type VerifyErrorCode =
  | "invalid_payload"
  | "unsupported_scheme"
  | "no_matching_requirement"
  | "recipient_mismatch"
  | "amount_mismatch"
  | "facilitator_mismatch"
  | "expired"
  | "deadline_too_far"
  | "invalid_signature"
  | "invalid_authorization";

export class PaymentVerificationError extends Error {
  constructor(readonly code: VerifyErrorCode, message: string) {
    super(message);
    this.name = "PaymentVerificationError";
  }
}

const fail = (code: VerifyErrorCode, message: string): never => {
  throw new PaymentVerificationError(code, message);
};

const HEX_SIG = /^0x[0-9a-fA-F]+$/;
const UINT = /^\d{1,78}$/;
const MAX_UINT256 = (1n << 256n) - 1n;
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function assertPayloadShape(p: unknown): asserts p is Q402Payload {
  if (!p || typeof p !== "object") fail("invalid_payload", "payment payload is missing");
  const x = p as Record<string, unknown>;
  for (const f of ["from", "to", "token", "facilitator"] as const) {
    if (typeof x[f] !== "string" || !isAddress(x[f] as string, { strict: false })) {
      fail("invalid_payload", `payload.${f} must be an address`);
    }
  }
  if (typeof x.amount !== "string" || !UINT.test(x.amount)) fail("invalid_payload", "payload.amount must be an atomic integer string");
  if (typeof x.nonce !== "string" || !UINT.test(x.nonce) || BigInt(x.nonce) > MAX_UINT256) {
    fail("invalid_payload", "payload.nonce must be a uint256 decimal string");
  }
  if (typeof x.deadline !== "number" || !Number.isInteger(x.deadline)) fail("invalid_payload", "payload.deadline must be unix seconds");
  if (typeof x.witnessSig !== "string" || !HEX_SIG.test(x.witnessSig)) fail("invalid_payload", "payload.witnessSig must be hex");
  const a = x.authorization as Record<string, unknown> | undefined;
  if (
    !a ||
    typeof a.chainId !== "number" ||
    typeof a.address !== "string" ||
    typeof a.nonce !== "number" ||
    typeof a.yParity !== "number" ||
    typeof a.r !== "string" ||
    typeof a.s !== "string"
  ) {
    fail("invalid_payload", "payload.authorization must be an EIP-7702 authorization {chainId,address,nonce,yParity,r,s}");
  }
}

/** Pick the requirement the buyer is paying against. */
export function selectRequirement(
  envelope: PaymentPayloadEnvelope,
  requirements: Q402PaymentRequirement[],
): Q402PaymentRequirement {
  const scheme = envelope.accepted?.scheme ?? envelope.scheme ?? "q402";
  if (scheme !== "q402") fail("unsupported_scheme", `scheme "${scheme}" is not accepted here; use "q402"`);
  const network = envelope.accepted?.network ?? envelope.network;
  const asset = envelope.accepted?.asset ?? envelope.payload?.token;
  const match = requirements.find(
    (r) => (!network || r.network === network) && typeof asset === "string" && eq(r.asset, asset),
  );
  if (!match) fail("no_matching_requirement", `no accepted payment option for network=${network} asset=${asset}`);
  return match!;
}

export interface VerifyOptions {
  now: number;
  chains: Record<string, ChainInfo>;
}

/**
 * Check a decoded payment against the quoted requirement: shape, recipient,
 * exact amount, token, facilitator, deadline window, the EIP-712 witness
 * signature and the EIP-7702 authorization signer and target.
 */
export async function verifyPayment(
  envelope: PaymentPayloadEnvelope,
  requirements: Q402PaymentRequirement[],
  opts: VerifyOptions,
): Promise<{ requirement: Q402PaymentRequirement; payload: Q402Payload; chain: ChainInfo }> {
  if (!envelope || (envelope.x402Version !== 1 && envelope.x402Version !== 2)) {
    fail("invalid_payload", "x402Version must be 1 or 2");
  }
  assertPayloadShape(envelope.payload);
  const payload = envelope.payload;
  const requirement = selectRequirement(envelope, requirements);
  const chain = chainByNetwork(requirement.network, opts.chains as never);
  if (!chain) fail("no_matching_requirement", `unknown network ${requirement.network}`);

  if (!eq(payload.to, requirement.payTo)) fail("recipient_mismatch", "payment recipient does not match payTo");
  if (!eq(payload.token, requirement.asset)) fail("no_matching_requirement", "payment token does not match the quoted asset");
  if (BigInt(payload.amount) !== BigInt(requirement.amount)) {
    fail("amount_mismatch", `amount must be exactly ${requirement.amount} atomic units`);
  }
  if (!eq(payload.facilitator, requirement.extra.facilitator)) {
    fail("facilitator_mismatch", "facilitator does not match the Q402 relayer in the quote");
  }
  if (payload.deadline <= opts.now + 5) fail("expired", "authorization deadline has passed");
  if (payload.deadline > opts.now + requirement.maxTimeoutSeconds + 60) {
    fail("deadline_too_far", `deadline must be within ${requirement.maxTimeoutSeconds}s`);
  }

  const owner = getAddress(payload.from);
  const validWitness = await verifyTypedData({
    address: owner,
    domain: { name: chain!.domainName, version: "1", chainId: chain!.chainId, verifyingContract: owner },
    types: TRANSFER_AUTHORIZATION_TYPES,
    primaryType: "TransferAuthorization",
    message: {
      owner,
      facilitator: getAddress(payload.facilitator),
      token: getAddress(payload.token),
      recipient: getAddress(payload.to),
      amount: BigInt(payload.amount),
      nonce: BigInt(payload.nonce),
      deadline: BigInt(payload.deadline),
    },
    signature: payload.witnessSig,
  }).catch(() => false);
  if (!validWitness) fail("invalid_signature", "TransferAuthorization signature does not recover to payload.from");

  const auth = payload.authorization;
  if (auth.chainId !== chain!.chainId) fail("invalid_authorization", "EIP-7702 authorization is for a different chain");
  if (!eq(auth.address, requirement.extra.implContract)) {
    fail("invalid_authorization", "EIP-7702 authorization must delegate to the Q402 implementation contract");
  }
  let signer: Hex | undefined;
  try {
    signer = await recoverAuthorizationAddress({
      authorization: { chainId: auth.chainId, address: getAddress(auth.address), nonce: auth.nonce },
      signature: { r: auth.r, s: auth.s, yParity: auth.yParity },
    });
  } catch {
    signer = undefined;
  }
  if (!signer || !eq(signer, owner)) fail("invalid_authorization", "EIP-7702 authorization is not signed by payload.from");

  return { requirement, payload, chain: chain! };
}
