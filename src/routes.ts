import type { ResolvedRoute, RouteTable } from "./types.js";

interface CompiledRoute {
  key: string;
  method: string;
  regex: RegExp;
}

const cache = new WeakMap<RouteTable, CompiledRoute[]>();

function compile(routes: RouteTable): CompiledRoute[] {
  const hit = cache.get(routes);
  if (hit) return hit;
  const compiled = Object.keys(routes).map((key) => {
    const parts = key.trim().split(/\s+/);
    const [method, path] = parts.length === 2 ? parts : ["*", parts[0]];
    if (!path.startsWith("/")) throw new Error(`route "${key}" must look like "GET /path"`);
    const pattern = path
      .split("/")
      .map((seg) => {
        if (seg === "*") return ".*";
        if (seg.startsWith(":")) return "[^/]+";
        return seg.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      })
      .join("/");
    return { key, method: method.toUpperCase(), regex: new RegExp(`^${pattern}/?$`) };
  });
  cache.set(routes, compiled);
  return compiled;
}

/** First matching route wins, in insertion order. */
export function matchRoute(routes: RouteTable, method: string, pathname: string): ResolvedRoute | undefined {
  const m = method.toUpperCase();
  for (const r of compile(routes)) {
    if ((r.method === "*" || r.method === m || (r.method === "GET" && m === "HEAD")) && r.regex.test(pathname)) {
      return { key: r.key, pricing: routes[r.key] };
    }
  }
  return undefined;
}
