import type { ChainKey, TokenSymbol } from "./chains.js";
import type { Eip7702Authorization, Hex, RelayResult } from "./types.js";

export const DEFAULT_RELAY_BASE_URL = "https://q402.quackai.ai/api";

/** Facilitator address used in sandbox mode. Not a real relayer. */
export const SANDBOX_FACILITATOR: Hex = "0x0000000000000000000000000000000000000402";

export interface RelaySettleRequest {
  chain: ChainKey;
  token: TokenSymbol;
  from: Hex;
  to: Hex;
  /** Atomic amount as a decimal string. */
  amount: string;
  deadline: number;
  nonce: string;
  witnessSig: Hex;
  authorization: Eip7702Authorization;
  facilitator: Hex;
}

export interface RelayClient {
  readonly mode: "sandbox" | "live";
  /** The relayer address that must appear as `facilitator` in the signed witness. */
  getFacilitator(): Promise<Hex>;
  /** Submit a verified payment. Throws RelayError when the relay refuses it. */
  settle(req: RelaySettleRequest): Promise<RelayResult>;
}

export class RelayError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = "RelayError";
  }
}

export interface Q402RelayClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Facilitator cache lifetime in ms. Defaults to 10 minutes. */
  facilitatorTtlMs?: number;
  timeoutMs?: number;
}

/** Talks to the real Q402 relay: GET /relay/info and POST /relay. */
export class Q402RelayClient implements RelayClient {
  readonly mode = "live" as const;
  private facilitator?: { value: Hex; expires: number };
  private readonly baseUrl: string;
  private readonly doFetch: typeof fetch;

  constructor(private readonly opts: Q402RelayClientOptions) {
    if (!opts.apiKey) throw new Error("Q402 live mode needs an apiKey (set it as a Worker secret)");
    this.baseUrl = (opts.baseUrl ?? DEFAULT_RELAY_BASE_URL).replace(/\/$/, "");
    this.doFetch = opts.fetch ?? ((...args) => fetch(...args));
  }

  async getFacilitator(): Promise<Hex> {
    const now = Date.now();
    if (this.facilitator && this.facilitator.expires > now) return this.facilitator.value;
    const res = await this.doFetch(`${this.baseUrl}/relay/info`, {
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) throw new RelayError(`relay/info failed (HTTP ${res.status})`, 502);
    const data = (await res.json()) as { facilitator?: string };
    if (!data.facilitator || !/^0x[0-9a-fA-F]{40}$/.test(data.facilitator)) {
      throw new RelayError("relay/info did not return a facilitator address", 502);
    }
    this.facilitator = { value: data.facilitator as Hex, expires: now + (this.opts.facilitatorTtlMs ?? 600_000) };
    return this.facilitator.value;
  }

  async settle(req: RelaySettleRequest): Promise<RelayResult> {
    const body = { apiKey: this.opts.apiKey, ...req };
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}/relay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
      });
    } catch (e) {
      throw new RelayError(`relay unreachable: ${e instanceof Error ? e.message : String(e)}`, 502);
    }
    let data: Record<string, unknown> = {};
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok || data.success !== true || typeof data.txHash !== "string") {
      throw new RelayError(
        typeof data.error === "string" ? data.error : `relay refused the payment (HTTP ${res.status})`,
        res.ok ? 502 : res.status,
        typeof data.code === "string" ? data.code : undefined,
      );
    }
    return {
      success: true,
      txHash: data.txHash as Hex,
      chain: req.chain,
      receiptId: typeof data.receiptId === "string" ? data.receiptId : undefined,
      receiptUrl: typeof data.receiptUrl === "string" ? data.receiptUrl : undefined,
      blockNumber: typeof data.blockNumber === "string" ? data.blockNumber : undefined,
      // A q402_test_* key gets simulated results from the relay itself.
      sandbox: data.sandbox === true || this.opts.apiKey.startsWith("q402_test_"),
      raw: data,
    };
  }
}

/**
 * Offline relay used in sandbox mode. It never makes a network call and never
 * moves funds: it returns a deterministic fake tx hash derived from the
 * signature, so the full 402 -> sign -> settle -> 200 loop runs for free.
 */
export class SandboxRelayClient implements RelayClient {
  readonly mode = "sandbox" as const;
  readonly settled: RelaySettleRequest[] = [];

  async getFacilitator(): Promise<Hex> {
    return SANDBOX_FACILITATOR;
  }

  async settle(req: RelaySettleRequest): Promise<RelayResult> {
    this.settled.push(req);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(req.witnessSig + req.nonce));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const receiptId = `rct_sandbox_${hex.slice(0, 24)}`;
    return {
      success: true,
      txHash: `0x${hex}`,
      chain: req.chain,
      receiptId,
      receiptUrl: undefined,
      sandbox: true,
    };
  }
}
