import { Resolver } from "node:dns/promises";
import { assertHostname, displayHostname, relativeName } from "./hostname";
import { canonicalIp, hasIp, isCloudflareIp, isIp, isPrivateIp } from "./ip";

/**
 * The DNS side of a custom domain: what to tell the user to set, how a name is looked up, and what
 * the answer means for this server.
 */

// ─── Looking a name up ───────────────────────────────────────────────────────

/** What public DNS says about a name right now. */
export type Lookup = {
  a: string[];
  aaaa: string[];
  /** Where the name is an alias of, when it is one. Only shown to the user. */
  cname: string | null;
  /** Set when no resolver could be asked. An empty answer is not an error. */
  error: string | null;
};

export type ResolveFn = (hostname: string) => Promise<Lookup>;

/**
 * Public resolvers, not the server's own: Let's Encrypt and visitors see public DNS, and a resolver
 * inside the server's network can give a different or an old answer.
 */
export const PUBLIC_RESOLVERS = ["1.1.1.1", "8.8.8.8", "9.9.9.9"];
const DOH_ENDPOINTS = ["https://cloudflare-dns.com/dns-query", "https://dns.google/resolve"];

/** "No such name" and "no record of this type" are answers. Anything else means the resolver failed. */
const EMPTY_CODES = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN", "NODATA"]);

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out`), { code: "ETIMEOUT" })), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function overUdp(hostname: string, servers: string[], timeoutMs: number): Promise<Lookup> {
  const resolver = new Resolver({ timeout: Math.max(500, Math.floor(timeoutMs / 2)), tries: 2 });
  resolver.setServers(servers);
  const ask = async <T>(fn: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await withTimeout(fn(), timeoutMs, "DNS look-up");
    } catch (err: any) {
      if (EMPTY_CODES.has(err?.code)) return [];
      throw err;
    }
  };
  try {
    const [a, aaaa, cname] = await Promise.all([
      ask(() => resolver.resolve4(hostname)),
      ask(() => resolver.resolve6(hostname)),
      ask(() => resolver.resolveCname(hostname)).catch(() => [] as string[]),
    ]);
    return { a, aaaa, cname: cname[0]?.replace(/\.$/, "").toLowerCase() ?? null, error: null };
  } finally {
    resolver.cancel();
  }
}

/** DNS over HTTPS (the JSON form both Cloudflare and Google answer), for servers that cannot send DNS packets out. */
async function overHttps(hostname: string, fetchFn: typeof fetch, timeoutMs: number): Promise<Lookup> {
  let lastError = "no resolver answered";
  for (const endpoint of DOH_ENDPOINTS) {
    try {
      const ask = async (type: "A" | "AAAA") => {
        const url = new URL(endpoint);
        url.searchParams.set("name", hostname);
        url.searchParams.set("type", type);
        const res = await fetchFn(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body: any = await res.json();
        // 0 = answered, 3 = no such name. Anything else (2 = the name's own servers failed) is a failure.
        if (body?.Status !== 0 && body?.Status !== 3) throw new Error(`DNS status ${body?.Status}`);
        return (Array.isArray(body?.Answer) ? body.Answer : []) as Array<{ type: number; data: string }>;
      };
      const [a, aaaa] = await Promise.all([ask("A"), ask("AAAA")]);
      const cname = [...a, ...aaaa].find((r) => r.type === 5)?.data;
      return {
        a: a.filter((r) => r.type === 1 && isIp(r.data)).map((r) => r.data),
        aaaa: aaaa.filter((r) => r.type === 28 && isIp(r.data)).map((r) => r.data),
        cname: cname ? String(cname).replace(/\.$/, "").toLowerCase() : null,
        error: null,
      };
    } catch (err: any) {
      lastError = String(err?.message ?? err);
    }
  }
  throw new Error(lastError);
}

/**
 * Looks a name up through public resolvers, with a time limit. Never throws: when nothing could be
 * asked, `error` says so and the caller keeps what it knew before.
 */
export function createPublicResolver(opts: { servers?: string[]; timeoutMs?: number; fetch?: typeof fetch } = {}): ResolveFn {
  const servers = opts.servers ?? PUBLIC_RESOLVERS;
  const timeoutMs = opts.timeoutMs ?? 4000;
  return async (name) => {
    const hostname = assertHostname(name);
    try {
      return await overUdp(hostname, servers, timeoutMs);
    } catch (udpError: any) {
      try {
        return await overHttps(hostname, opts.fetch ?? fetch, timeoutMs);
      } catch {
        const code = udpError?.code ? String(udpError.code) : String(udpError?.message ?? "no answer");
        return { a: [], aaaa: [], cname: null, error: code === "ESERVFAIL" ? "the domain's name servers gave an error" : code === "ETIMEOUT" ? "no answer in time" : code };
      }
    }
  };
}

// ─── What the answer means ───────────────────────────────────────────────────

export type ServerAddresses = { ipv4: string[]; ipv6: string[] };

export type DnsState = "ok" | "proxied" | "missing" | "wrong" | "error";

export type Verdict = {
  state: DnsState;
  /** One plain sentence (or two) for the panel. */
  message: string;
  /** The addresses the name resolved to. */
  found: string[];
};

const list = (items: string[]) => items.join(", ");

/**
 * Compares what DNS says with this server's public addresses.
 *
 *   ok       every address is this server's
 *   proxied  the name resolves to Cloudflare, which passes visitors on (DNS cannot show to where)
 *   missing  there is no record yet
 *   wrong    it points somewhere else, or also somewhere else
 *   error    nothing could be decided now; the earlier state stands
 */
export function dnsVerdict(hostname: string, lookup: Lookup, server: ServerAddresses): Verdict {
  const name = displayHostname(hostname);
  const a = [...new Set(lookup.a.map(canonicalIp))];
  const aaaa = [...new Set(lookup.aaaa.map(canonicalIp))];
  const found = [...a, ...aaaa];

  if (!found.length) {
    if (lookup.error) return { state: "error", message: `Could not look up ${name} just now (${lookup.error}). It is checked again soon.`, found };
    return { state: "missing", message: `${name} has no DNS record yet.`, found };
  }

  const viaCloudflare = found.filter(isCloudflareIp);
  if (viaCloudflare.length === found.length) {
    return { state: "proxied", message: `${name} goes through Cloudflare. Cloudflare serves HTTPS to visitors.`, found };
  }
  if (viaCloudflare.length) {
    return { state: "wrong", message: `${name} points to Cloudflare and to another address (${list(found.filter((ip) => !isCloudflareIp(ip)))}). Keep only one of the two.`, found };
  }

  if (!server.ipv4.length && !server.ipv6.length) {
    return { state: "error", message: "This server's public address is not known, so the record cannot be compared. An admin can set it in Settings › Domains.", found };
  }

  const strayA = a.filter((ip) => !hasIp(server.ipv4, ip));
  const strayAaaa = aaaa.filter((ip) => !hasIp(server.ipv6, ip));
  const want = server.ipv4[0] ?? server.ipv6[0]!;

  if (strayA.length) {
    if (strayA.some(isPrivateIp)) {
      return { state: "wrong", message: `${name} points to ${list(strayA)}, an address that only works inside a private network. It must point to ${want}.`, found };
    }
    if (strayA.length < a.length) {
      return { state: "wrong", message: `${name} has more than one A record. Remove ${list(strayA)} and keep ${list(a.filter((ip) => !strayA.includes(ip)))}.`, found };
    }
    return { state: "wrong", message: `${name} points to ${list(strayA)}. It must point to ${want}.`, found };
  }
  if (strayAaaa.length) {
    // Let's Encrypt prefers IPv6: one stale AAAA record is enough to make the certificate fail.
    return a.length
      ? { state: "wrong", message: `${name} also has an IPv6 (AAAA) record that points to another server (${list(strayAaaa)}). Remove it, or the certificate cannot be issued.`, found }
      : { state: "wrong", message: `${name} points to ${list(strayAaaa)}. It must point to ${want}.`, found };
  }
  return { state: "ok", message: `${name} points to this server.`, found };
}

// ─── What to tell the user to set ────────────────────────────────────────────

export type RecordToSet = {
  type: "A" | "AAAA" | "CNAME";
  /** As DNS providers show it: "@" for the domain itself, "www", "app". */
  name: string;
  value: string;
  /** "A record, name @, value 100.27.224.143" */
  text: string;
  /** Not needed for the domain to work (the IPv6 record). */
  optional?: boolean;
};

const article = (type: string) => (type === "CNAME" ? "CNAME record" : `${type} record`);

/**
 * The records that make a hostname point here. A www name whose bare domain is on the same app is a
 * CNAME to it, so the address is written in one place; everything else is an A record (a CNAME is
 * not allowed on a domain itself).
 */
export function recordsFor(hostname: string, opts: { zone: string; server: ServerAddresses; cnameTo?: string | null }): RecordToSet[] {
  const name = relativeName(hostname, opts.zone);
  const make = (type: RecordToSet["type"], value: string, optional?: boolean): RecordToSet => ({
    type,
    name,
    value,
    text: `${article(type)}, name ${name}, value ${value}`,
    ...(optional ? { optional } : {}),
  });
  if (opts.cnameTo) return [make("CNAME", opts.cnameTo)];
  const out: RecordToSet[] = [];
  if (opts.server.ipv4[0]) out.push(make("A", opts.server.ipv4[0]));
  if (opts.server.ipv6[0]) out.push(make("AAAA", opts.server.ipv6[0], opts.server.ipv4.length > 0));
  return out;
}
