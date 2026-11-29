/**
 * The one place that talks to Cloudflare's API.
 *
 * Every call has a time limit and fails with a sentence a person can act on. The token is sent in
 * the Authorization header only: it is never part of an error, a log line or a return value.
 */

const API = "https://api.cloudflare.com/client/v4";
/** What Deploy King writes into a record's comment. Cloudflare shows it next to the record. */
export const RECORD_COMMENT = "Created by Deploy King";

export type CloudflareZone = { id: string; name: string; status: string };
export type CloudflareRecord = { id: string; type: string; name: string; content: string; proxied: boolean; ttl: number; comment: string | null };
export type RecordInput = { type: "A" | "AAAA" | "CNAME"; name: string; content: string; proxied: boolean };

export type CloudflareErrorKind = "token" | "permission" | "not_found" | "exists" | "rate_limit" | "timeout" | "network" | "api";

export class CloudflareError extends Error {
  constructor(message: string, readonly kind: CloudflareErrorKind, readonly status = 0) {
    super(message);
    this.name = "CloudflareError";
  }
}

/** Zone and record ids are 32 hex characters. Anything else never reaches a URL. */
const ID_RE = /^[a-f0-9]{32}$/;
function id(value: string, what: string): string {
  if (typeof value !== "string" || !ID_RE.test(value)) throw new CloudflareError(`Cloudflare gave an unexpected ${what} id.`, "api");
  return value;
}

export type CloudflareOptions = { fetch?: typeof fetch; timeoutMs?: number; baseUrl?: string };

export type CloudflareClient = ReturnType<typeof createCloudflare>;

export function createCloudflare(token: string, opts: CloudflareOptions = {}) {
  const fetchFn = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const base = (opts.baseUrl ?? API).replace(/\/+$/, "");
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{20,200}$/.test(token)) {
    throw new CloudflareError("That does not look like a Cloudflare API token. Copy the whole token again.", "token");
  }

  /** `about`: the zone or name the call is for, used in the sentence when it is refused. */
  async function call<T>(method: string, path: string, about: string, body?: unknown, query?: Record<string, string>): Promise<{ result: T; pages: number }> {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    let res: Response;
    try {
      res = await fetchFn(url, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: any) {
      if (err?.name === "TimeoutError" || err?.name === "AbortError") throw new CloudflareError("Cloudflare did not answer in time. Try again.", "timeout");
      throw new CloudflareError("Could not reach Cloudflare. Check that this server can open https://api.cloudflare.com.", "network");
    }
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      // not JSON: handled by the status below
    }
    if (res.ok && data?.success) return { result: data.result as T, pages: Number(data.result_info?.total_pages ?? 1) };

    const errors: Array<{ code?: number; message?: string }> = Array.isArray(data?.errors) ? data.errors : [];
    const codes = errors.map((e) => Number(e.code));
    const said = errors.map((e) => String(e.message ?? "")).filter(Boolean).join("; ").slice(0, 200);
    if (res.status === 429) throw new CloudflareError("Cloudflare is limiting requests right now. Try again in a minute.", "rate_limit", 429);
    if (res.status === 401 || codes.includes(1000) || codes.includes(6003) || codes.includes(6111)) {
      throw new CloudflareError("Cloudflare did not accept this token. It may be mistyped, expired or deleted.", "token", res.status);
    }
    if (res.status === 403 || codes.includes(10000) || codes.includes(9109)) {
      throw new CloudflareError(
        method === "GET"
          ? `This token cannot read ${about}. It needs the permissions Zone › Zone › Read and Zone › DNS › Edit.`
          : `This token cannot edit DNS for ${about}. It needs the permission Zone › DNS › Edit for that zone.`,
        "permission",
        res.status
      );
    }
    if (codes.some((c) => c === 81053 || c === 81057 || c === 81058)) {
      throw new CloudflareError(`${about} already has a DNS record that is in the way.`, "exists", res.status);
    }
    if (res.status === 404) throw new CloudflareError(`Cloudflare could not find that (${about}). It may have been removed there.`, "not_found", 404);
    throw new CloudflareError(`Cloudflare refused the request for ${about}${said ? `: ${said}` : ` (status ${res.status})`}.`, "api", res.status);
  }

  async function all<T>(path: string, about: string, query: Record<string, string>): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= 20; page++) {
      const r = await call<T[]>("GET", path, about, undefined, { ...query, per_page: "100", page: String(page) });
      out.push(...(r.result ?? []));
      if (page >= r.pages) break;
    }
    return out;
  }

  const zone = (z: any): CloudflareZone => ({ id: String(z.id), name: String(z.name).toLowerCase(), status: String(z.status ?? "") });
  const record = (r: any): CloudflareRecord => ({
    id: String(r.id),
    type: String(r.type),
    name: String(r.name).toLowerCase(),
    content: String(r.content),
    proxied: !!r.proxied,
    ttl: Number(r.ttl ?? 1),
    comment: r.comment == null ? null : String(r.comment),
  });

  return {
    /** The zones this token can see. An empty list is a valid answer (a token with no zone). */
    async listZones(): Promise<CloudflareZone[]> {
      return (await all<any>("/zones", "your Cloudflare zones", {})).map(zone);
    },

    /** The A, AAAA and CNAME records of one name: the ones that decide where it points. */
    async recordsFor(zoneId: string, name: string): Promise<CloudflareRecord[]> {
      const records = await all<any>(`/zones/${id(zoneId, "zone")}/dns_records`, name, { name });
      return records.map(record).filter((r) => r.name === name.toLowerCase() && ["A", "AAAA", "CNAME"].includes(r.type));
    },

    async createRecord(zoneId: string, input: RecordInput): Promise<CloudflareRecord> {
      const r = await call<any>("POST", `/zones/${id(zoneId, "zone")}/dns_records`, input.name, { ...input, ttl: 1, comment: RECORD_COMMENT });
      return record(r.result);
    },

    /** Changes a record in place. Its comment is left alone: a record that was there before is not ours. */
    async updateRecord(zoneId: string, recordId: string, input: RecordInput): Promise<CloudflareRecord> {
      const r = await call<any>("PATCH", `/zones/${id(zoneId, "zone")}/dns_records/${id(recordId, "record")}`, input.name, { ...input, ttl: 1 });
      return record(r.result);
    },

    /** True when it is gone afterwards, also when it was gone already. */
    async deleteRecord(zoneId: string, recordId: string, about = "the record"): Promise<boolean> {
      try {
        await call<any>("DELETE", `/zones/${id(zoneId, "zone")}/dns_records/${id(recordId, "record")}`, about);
        return true;
      } catch (err) {
        if (err instanceof CloudflareError && err.kind === "not_found") return true;
        throw err;
      }
    },
  };
}
