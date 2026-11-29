import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

/**
 * Outbound requests to addresses a user typed (workflow steps, message webhooks, Git repositories).
 *
 * This product runs on cloud servers. From the server, 169.254.169.254 hands out the server's own cloud
 * credentials, and private addresses reach the platform's PostgreSQL, Redis and API and other people's
 * apps. So:
 *   metadata  link-local and cloud metadata addresses: never, for anyone
 *   private   loopback, private ranges, carrier-grade NAT, multicast: only when the caller allows it (admins)
 *   public    everything else
 * The check runs when the connection is made (guardedFetch), not only before, so a name that answers
 * with a public address first and a private one a moment later ("DNS rebinding") is caught too.
 */
export type AddressKind = "metadata" | "private" | "public";

function v4Parts(a: string): number[] | null {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(a);
  return m ? m.slice(1).map(Number) : null;
}

function v6Groups(a: string): number[] | null {
  if (!net.isIPv6(a) || a.includes(".")) return null;
  const [head, tail] = a.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined ? (tail ? tail.split(":") : []) : null;
  const parts = t === null ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  return parts.length === 8 ? parts.map((x) => parseInt(x || "0", 16)) : null;
}

export function addressKind(addr: string): AddressKind {
  const a = addr.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const p = v4Parts(a);
  if (p) {
    if (p[0] === 169 && p[1] === 254) return "metadata";
    if (a.endsWith("100.100.100.200")) return "metadata"; // Alibaba Cloud
    if (p[0] === 0 || p[0] === 127 || p[0] === 10) return "private";
    if (p[0] === 172 && p[1]! >= 16 && p[1]! <= 31) return "private";
    if (p[0] === 192 && p[1] === 168) return "private";
    if (p[0] === 100 && p[1]! >= 64 && p[1]! <= 127) return "private";
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return "private";
    if (p[0]! >= 224) return "private";
    return "public";
  }
  if (/^fe[89ab]/.test(a) || a === "fd00:ec2::254") return "metadata";
  if (a === "::1" || a === "::" || /^f[cd]/.test(a) || /^ff/.test(a)) return "private";
  const g = v6Groups(a);
  if (g) {
    const zeros = g.slice(0, 5).every((x) => x === 0);
    const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
    if ((zeros && (g[5] === 0xffff || g[5] === 0)) || nat64) return addressKind(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`);
  }
  return "public";
}

export class BlockedAddressError extends Error {}

export function refusal(host: string, kind: AddressKind): string | null {
  if (kind === "metadata") return "Requests to link-local or cloud metadata addresses are blocked";
  if (kind === "private") return `${host} is a private or internal address. Only an administrator can use those.`;
  return null;
}

/** Throws when this host (a name or an address) is, or resolves to, an address the caller may not reach. */
export async function assertReachable(host: string, opts: { allowPrivate: boolean }): Promise<void> {
  const h = host.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(h) ? [h] : (await dns.promises.lookup(h, { all: true }).catch(() => [])).map((a) => a.address);
  for (const a of addrs) {
    const kind = addressKind(a);
    if (kind === "metadata" || (kind === "private" && !opts.allowPrivate)) throw new BlockedAddressError(refusal(h, kind)!);
  }
}

/** A dns.lookup that refuses the addresses the caller may not reach, at the moment the socket connects. */
export function guardedLookup(opts: { allowPrivate: boolean }): net.LookupFunction {
  return ((hostname: string, options: any, cb: any) => {
    if (typeof options === "function") (cb = options), (options = {});
    dns.lookup(hostname, { ...options, all: true }, (err, list: any) => {
      if (err) return cb(err);
      const arr: dns.LookupAddress[] = Array.isArray(list) ? list : [{ address: list, family: 4 }];
      for (const a of arr) {
        const kind = addressKind(a.address);
        if (kind === "metadata" || (kind === "private" && !opts.allowPrivate)) return cb(new BlockedAddressError(refusal(hostname, kind)!));
      }
      if (options.all) return cb(null, arr);
      cb(null, arr[0]!.address, arr[0]!.family);
    });
  }) as net.LookupFunction;
}

/**
 * fetch() for addresses a user typed: never follows redirects (the caller checks each hop), checks the
 * address when connecting, and reads at most `maxBytes` of the answer.
 */
export async function guardedFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }, opts: { allowPrivate: boolean; maxBytes?: number }): Promise<Response> {
  const u = new URL(url);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new BlockedAddressError("Only http and https URLs are allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    const r = refusal(host, addressKind(host));
    if (r && (addressKind(host) === "metadata" || !opts.allowPrivate)) throw new BlockedAddressError(r);
  }
  const max = opts.maxBytes ?? 5 * 1024 * 1024;
  const lib = u.protocol === "https:" ? https : http;
  return new Promise<Response>((resolve, reject) => {
    const req = lib.request(u, { method: init.method ?? "GET", headers: init.headers, lookup: guardedLookup(opts), signal: init.signal, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > max) {
          res.destroy();
          return;
        }
        chunks.push(c);
      });
      res.on("error", reject);
      res.on("close", () => {
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
        const status = res.statusCode ?? 502;
        const nullBody = [101, 204, 205, 304].includes(status);
        resolve(new Response(nullBody ? null : Buffer.concat(chunks), { status, headers }));
      });
    });
    req.on("error", reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}
