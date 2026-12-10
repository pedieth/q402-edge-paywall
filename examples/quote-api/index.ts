/**
 * Demo: a pay-per-request API on Cloudflare Workers.
 *
 *   GET /                 free   service info
 *   GET /.well-known/x402 free   discovery manifest (served by the paywall)
 *   GET /api/quote        $0.01  a random quote
 *   GET /api/quote/:id    $0.01  a specific quote
 *   GET /api/weather      $0.02  current weather for ?lat=&lon= (Open-Meteo, no key needed)
 *
 * Runs in sandbox mode by default: the whole 402 -> sign -> settle -> 200 loop
 * works with no API key, no funds and no network calls to the relay.
 */
import { Hono } from "hono";
import { q402Paywall } from "../../src/hono";
import { DurableObjectNonceStore, Q402NonceDurableObject } from "../../src/nonce-store";
import type { ChainKey, Hex, PaywallMode, TokenSymbol } from "../../src/types";
import { QUOTES } from "./quotes";

export { Q402NonceDurableObject };

export interface Env {
  Q402_MODE?: PaywallMode;
  Q402_PAY_TO: Hex;
  Q402_API_KEY?: string;
  Q402_NETWORKS?: string;
  Q402_TOKENS?: string;
  Q402_QUOTE_PRICE?: string;
  Q402_WEATHER_PRICE?: string;
  NONCES?: DurableObjectNamespace;
}

const PLACEHOLDER_PAY_TO = "0x000000000000000000000000000000000000dEaD";
const list = <T extends string>(v: string | undefined): T[] | undefined =>
  v ? (v.split(",").map((s) => s.trim()).filter(Boolean) as T[]) : undefined;

const app = new Hono<{ Bindings: Env }>();

app.get("/", (c) =>
  c.json({
    name: "Q402 Edge Paywall demo",
    mode: c.env.Q402_MODE ?? "sandbox",
    paid: ["GET /api/quote", "GET /api/quote/:id", "GET /api/weather?lat=&lon="],
    discovery: "/.well-known/x402",
    source: "https://github.com/pedieth/q402-edge-paywall",
  }),
);

app.use(
  "*",
  q402Paywall((c) => {
    const env = c.env as Env;
    const mode = env.Q402_MODE ?? "sandbox";
    if (mode === "live" && env.Q402_PAY_TO.toLowerCase() === PLACEHOLDER_PAY_TO.toLowerCase()) {
      throw new Error("Set Q402_PAY_TO to your own wallet before switching to live mode");
    }
    return {
      mode,
      apiKey: env.Q402_API_KEY,
      payTo: env.Q402_PAY_TO,
      networks: list<ChainKey>(env.Q402_NETWORKS),
      tokens: list<TokenSymbol>(env.Q402_TOKENS),
      nonceStore: env.NONCES ? new DurableObjectNonceStore(env.NONCES as never) : undefined,
      routes: {
        "GET /api/quote": { price: env.Q402_QUOTE_PRICE ?? "0.01", description: "A random quote" },
        "GET /api/quote/:id": { price: env.Q402_QUOTE_PRICE ?? "0.01", description: "A quote by id" },
        "GET /api/weather": {
          price: env.Q402_WEATHER_PRICE ?? "0.02",
          description: "Current weather for a coordinate",
          // Reject bad input before asking for money.
          validate: (req) => (parseCoords(new URL(req.url)) ? undefined : badCoords()),
        },
      },
    };
  }),
);

app.get("/api/quote", (c) => c.json(QUOTES[Math.floor(Math.random() * QUOTES.length)]));

app.get("/api/quote/:id", (c) => {
  const q = QUOTES.find((x) => x.id === Number(c.req.param("id")));
  return q ? c.json(q) : c.json({ error: "not found" }, 404);
});

function parseCoords(url: URL): { lat: number; lon: number } | undefined {
  const lat = Number(url.searchParams.get("lat") ?? NaN);
  const lon = Number(url.searchParams.get("lon") ?? NaN);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return undefined;
  return { lat, lon };
}
const badCoords = () => Response.json({ error: "pass ?lat= and ?lon= as decimal degrees" }, { status: 400 });

app.get("/api/weather", async (c) => {
  const coords = parseCoords(new URL(c.req.url));
  if (!coords) return badCoords();
  const { lat, lon } = coords;
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,wind_speed_10m,weather_code`;
  const res = await fetch(url);
  if (!res.ok) return c.json({ error: "weather source unavailable" }, 502);
  const data = (await res.json()) as { current?: Record<string, unknown>; current_units?: Record<string, string> };
  return c.json({ lat, lon, current: data.current, units: data.current_units, source: "open-meteo.com" });
});

app.onError((err, c) => c.json({ error: "server_error", message: err.message }, 500));

export default app;
