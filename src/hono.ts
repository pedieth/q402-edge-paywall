import type { Context, MiddlewareHandler } from "hono";
import { createQ402Paywall, type Q402Paywall } from "./paywall.js";
import type { PaywallConfig } from "./types.js";

export type ConfigSource<C = Context> = PaywallConfig | ((c: C) => PaywallConfig);

/**
 * Hono middleware. Pass a config, or a factory that reads Worker bindings:
 *
 *   app.use("*", q402Paywall((c) => ({ mode: c.env.Q402_MODE, apiKey: c.env.Q402_API_KEY, ... })))
 *
 * The paywall is built once per `env` object and reused across requests.
 */
export function q402Paywall(source: ConfigSource): MiddlewareHandler {
  const byEnv = new WeakMap<object, Q402Paywall>();
  let single: Q402Paywall | undefined;

  const resolve = (c: Context): Q402Paywall => {
    if (typeof source !== "function") return (single ??= createQ402Paywall(source));
    const env = c.env as object | undefined;
    if (!env || typeof env !== "object") return createQ402Paywall(source(c));
    let pw = byEnv.get(env);
    if (!pw) {
      pw = createQ402Paywall(source(c));
      byEnv.set(env, pw);
    }
    return pw;
  };

  return async (c, next) => {
    let downstreamRan = false;
    const res = await resolve(c).handle(c.req.raw, async () => {
      downstreamRan = true;
      await next();
      return c.res;
    });
    if (!downstreamRan) return res;
    c.res = res;
  };
}
