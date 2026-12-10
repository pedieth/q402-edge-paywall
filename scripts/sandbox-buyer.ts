/**
 * Pays the demo Worker in sandbox mode with a throwaway key.
 *
 *   npm run dev            # terminal 1 (wrangler dev on :8787)
 *   npm run demo:buyer     # terminal 2
 *
 * The key is generated fresh on every run and holds nothing. In sandbox mode
 * no network call reaches the Q402 relay and no funds move.
 */
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { q402Fetch } from "../src/client";

const base = process.env.DEMO_URL ?? "http://127.0.0.1:8787";
const account = privateKeyToAccount(generatePrivateKey());

const challenge = await fetch(`${base}/api/quote`);
console.log(`GET /api/quote without payment -> HTTP ${challenge.status}`);

const { response, paid } = await q402Fetch(`${base}/api/quote`, undefined, {
  account,
  maxPrice: "0.05",
  prefer: [{ chain: "base", token: "USDT" }],
});
console.log(`paid with ${paid?.requirement.extra.token} on ${paid?.requirement.extra.chain} -> HTTP ${response.status}`);
console.log("body:", await response.json());
console.log("PAYMENT-RESPONSE:", paid?.settlement);
console.log("X-Q402-Tx-Hash:", response.headers.get("X-Q402-Tx-Hash"));
console.log("X-Q402-Receipt-Id:", response.headers.get("X-Q402-Receipt-Id"));
