import { createQ402Paywall, type Q402Paywall } from "./paywall.js";
import type { PaywallConfig } from "./types.js";

type FetchHandler<Env> = (request: Request, env: Env, ctx: unknown) => Response | Promise<Response>;

/**
 * Wrap a plain module Worker `fetch` handler (no framework):
 *
 *   export default withQ402Paywall((env) => ({ ...config }), async (req, env) => new Response("paid content"));
 */
export function withQ402Paywall<Env extends object>(
  config: PaywallConfig | ((env: Env) => PaywallConfig),
  handler: FetchHandler<Env>,
): { fetch: FetchHandler<Env> } {
  const byEnv = new WeakMap<object, Q402Paywall>();
  return {
    fetch(request, env, ctx) {
      let pw = byEnv.get(env);
      if (!pw) {
        pw = createQ402Paywall(typeof config === "function" ? config(env) : config);
        byEnv.set(env, pw);
      }
      return pw.handle(request, () => handler(request, env, ctx));
    },
  };
}
