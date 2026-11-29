import net from "node:net";

/**
 * The address a request came from, for sign-in limits and logs.
 *
 * X-Forwarded-For is written by whoever sends the request, so it is only read when the request came
 * from a proxy on this machine or its private network (the panel, Traefik), and then only its LAST
 * entry, which that proxy added. The first entry, which the code used before, is whatever the client
 * typed, so one address could pose as thousands and never hit a limit.
 *
 * Known gap: the panel (Next.js) only sets the header when the request has none, so a client that talks
 * to the panel's own port directly can still choose the value. The per-account limit in services/signin.ts
 * does not depend on the address for that reason.
 */
export function isProxyAddress(addr: string | null | undefined): boolean {
  if (!addr) return false;
  const a = addr.replace(/^::ffff:/i, "");
  if (a === "::1" || a.startsWith("127.")) return true;
  if (net.isIPv4(a)) {
    const [x, y] = a.split(".").map(Number);
    return x === 10 || (x === 172 && y! >= 16 && y! <= 31) || (x === 192 && y === 168);
  }
  return /^f[cd]/i.test(a);
}

export function clientAddress(req: { headers?: Record<string, unknown>; socket?: { remoteAddress?: string | null } }): string | null {
  const sock = req.socket?.remoteAddress ?? null;
  const raw = req.headers?.["x-forwarded-for"];
  const header = Array.isArray(raw) ? raw.join(",") : typeof raw === "string" ? raw : "";
  if (!header || !isProxyAddress(sock)) return sock;
  const parts = header.split(",").map((s) => s.trim()).filter(Boolean);
  const last = parts[parts.length - 1];
  return last && last.length <= 64 && net.isIP(last.replace(/^\[|\]$/g, "")) ? last : sock;
}
