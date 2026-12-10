/**
 * Chain and token registry for the networks this paywall supports.
 *
 * Values mirror the public Q402 docs (https://q402.quackai.ai/docs) and the
 * open-source Q402 MCP client (https://github.com/quackai-org/q402-mcp,
 * src/chains.ts). If Q402 rotates an implementation contract, override it
 * with `chainOverrides` in the paywall config instead of forking.
 */

export type ChainKey = "base" | "bnb";
export type TokenSymbol = "USDC" | "USDT";

export interface TokenInfo {
  symbol: TokenSymbol;
  address: `0x${string}`;
  decimals: number;
}

export interface ChainInfo {
  key: ChainKey;
  name: string;
  chainId: number;
  /** CAIP-2 id used in x402 `network` fields. */
  network: `eip155:${number}`;
  /** EIP-712 domain name used by the Q402 TransferAuthorization witness. */
  domainName: string;
  /** Q402 EIP-7702 implementation contract the payer delegates to. */
  implContract: `0x${string}`;
  explorer: string;
  tokens: Record<TokenSymbol, TokenInfo>;
}

export const CHAINS: Record<ChainKey, ChainInfo> = {
  base: {
    key: "base",
    name: "Base",
    chainId: 8453,
    network: "eip155:8453",
    domainName: "Q402 Base",
    // ERC-1271-capable implementation used by the current Q402 MCP client.
    // The docs page also lists 0x2fb2B2D110b6c5664e701666B3741240242bf350.
    implContract: "0xcb1C912D3849857754A0aE8CAA11b72f5a96142E",
    explorer: "https://basescan.org",
    tokens: {
      USDC: { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 },
      USDT: { symbol: "USDT", address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", decimals: 6 },
    },
  },
  bnb: {
    key: "bnb",
    name: "BNB Chain",
    chainId: 56,
    network: "eip155:56",
    domainName: "Q402 BNB Chain",
    implContract: "0x6cF4aD62C208b6494a55a1494D497713ba013dFa",
    explorer: "https://bscscan.com",
    tokens: {
      USDC: { symbol: "USDC", address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", decimals: 18 },
      USDT: { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18 },
    },
  },
};

export const SUPPORTED_CHAINS = Object.keys(CHAINS) as ChainKey[];
export const SUPPORTED_TOKENS: TokenSymbol[] = ["USDC", "USDT"];

export function chainByNetwork(network: string, registry: Record<ChainKey, ChainInfo> = CHAINS): ChainInfo | undefined {
  return Object.values(registry).find((c) => c.network === network);
}

export function tokenByAddress(chain: ChainInfo, address: string): TokenInfo | undefined {
  const a = address.toLowerCase();
  return Object.values(chain.tokens).find((t) => t.address.toLowerCase() === a);
}

/**
 * Convert a decimal price string ("0.01") into atomic token units without
 * going through floating point.
 */
export function toAtomic(amount: string, decimals: number): bigint {
  if (!/^\d+(\.\d+)?$/.test(amount)) {
    throw new Error(`invalid price "${amount}": use a positive decimal string such as "0.01"`);
  }
  const [whole, frac = ""] = amount.split(".");
  if (frac.length > decimals) {
    throw new Error(`price "${amount}" has more than ${decimals} decimal places`);
  }
  const raw = BigInt(whole + frac.padEnd(decimals, "0"));
  if (raw <= 0n) throw new Error(`price must be greater than zero (got "${amount}")`);
  return raw;
}
