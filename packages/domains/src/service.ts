import fs from "node:fs/promises";
import path from "node:path";
import tls from "node:tls";
import { and, asc, eq, inArray, isNotNull, lte, ne, or, isNull } from "drizzle-orm";
import { db, siteDomains, sites, type SiteDomain, type SiteDomainCertState, type SiteDomainDnsState } from "@dbbkp/db";
import { CloudflareError, type CloudflareRecord, type RecordInput } from "./cloudflare";
import { createPublicResolver, dnsVerdict, recordsFor, type RecordToSet, type ResolveFn, type ServerAddresses } from "./dns";
import { displayHostname, registrableDomain, zoneOf } from "./hostname";
import { buildDynamicConfig, toYaml, type RouteSite } from "./traefik";
import { cloudflareConnection, serverAddresses, type CloudflareSource } from "./settings";

/**
 * Custom domains at run time: checking DNS, keeping the proxy's file in step, and the Cloudflare
 * records Deploy King manages. Used by the API (add, remove, "Check again") and by the worker (the
 * re-checks on a schedule).
 */

// ─── Settings from the environment ───────────────────────────────────────────

const env = () => ({
  tls: (process.env.DBBKP_TLS ?? "true") !== "false",
  certResolver: process.env.DBBKP_CERT_RESOLVER || "letsencrypt",
  entryWeb: process.env.TRAEFIK_ENTRYPOINT_WEB || "web",
  entryWebSecure: process.env.TRAEFIK_ENTRYPOINT_WEBSECURE || "websecure",
  publicHttpPort: Number(process.env.DBBKP_PUBLIC_HTTP_PORT || 80),
  /** The folder Traefik's file provider watches. Unset: custom domains are stored and checked but not routed. */
  dynamicDir: process.env.DK_TRAEFIK_DYNAMIC_DIR || "",
  traefikHost: process.env.DK_TRAEFIK_HOST || "dbbkp-traefik",
  traefikHttpsPort: Number(process.env.DK_TRAEFIK_HTTPS_PORT || 443),
});

export const ROUTES_FILE = "deploy-king-domains.yml";

// ─── What can be replaced in tests ───────────────────────────────────────────

export type CertProbe = { state: "issued"; expiresAt: Date | null } | { state: "default" } | { state: "unreachable"; error: string };
export type DomainDeps = { resolve: ResolveFn; probeCert: (hostname: string) => Promise<CertProbe>; now: () => Date };

/** Asks the proxy for the name's certificate, the way a browser would (by name), and reads what comes back. */
export function probeCertificate(hostname: string): Promise<CertProbe> {
  const e = env();
  return new Promise((resolve) => {
    const socket = tls.connect({ host: e.traefikHost, port: e.traefikHttpsPort, servername: hostname, rejectUnauthorized: false, timeout: 5000 });
    const done = (r: CertProbe) => {
      socket.destroy();
      resolve(r);
    };
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      const names = String(cert?.subjectaltname ?? "").split(/,\s*/).map((n) => n.replace(/^DNS:/, "").toLowerCase());
      const covers = names.includes(hostname) || names.includes("*." + hostname.split(".").slice(1).join("."));
      // Trusted by the system's CAs and made for this name: a real certificate, not Traefik's stand-in.
      if (socket.authorized && covers) done({ state: "issued", expiresAt: cert?.valid_to ? new Date(cert.valid_to) : null });
      else done({ state: "default" });
    });
    socket.once("timeout", () => done({ state: "unreachable", error: "the proxy did not answer in time" }));
    socket.once("error", (err) => done({ state: "unreachable", error: err.message }));
  });
}

let deps: DomainDeps = { resolve: createPublicResolver(), probeCert: probeCertificate, now: () => new Date() };
export function setDomainDeps(partial: Partial<DomainDeps>) {
  deps = { ...deps, ...partial };
}

// ─── The re-check schedule ───────────────────────────────────────────────────

const MIN = 60_000;
/** Waiting for DNS: soon at first, then less and less often. */
const WAITING = [1, 2, 5, 10, 30, 60].map((m) => m * MIN);
/** DNS is right, the certificate is on its way: Let's Encrypt usually takes seconds to a few minutes. */
const ISSUING = [1, 1, 2, 5, 10].map((m) => m * MIN);

/** How long until the next check. `attempts`: checks since the state last changed. */
export function nextCheckDelay(dns: SiteDomainDnsState, cert: SiteDomainCertState, attempts: number): number {
  const ready = dns === "ok" || dns === "proxied";
  if (ready && (cert === "issued" || cert === "cloudflare" || cert === "off")) return 24 * 60 * MIN;
  if (ready) return ISSUING[attempts] ?? 30 * MIN;
  return WAITING[attempts] ?? 6 * 60 * MIN;
}

/** After this long with DNS right and still no certificate, it is shown as a problem. */
const ISSUE_PATIENCE_MS = 30 * MIN;

// ─── Status for people ───────────────────────────────────────────────────────

export type DomainStatus = "waiting" | "issuing" | "active" | "problem";

export function domainStatus(d: Pick<SiteDomain, "dnsState" | "certState" | "routed">): DomainStatus {
  if (d.dnsState === "wrong" || d.certState === "problem") return "problem";
  if ((d.dnsState === "ok" || d.dnsState === "proxied") && d.routed) {
    return d.certState === "issued" || d.certState === "cloudflare" || d.certState === "off" ? "active" : "issuing";
  }
  return "waiting";
}

export const STATUS_TEXT: Record<DomainStatus, string> = {
  waiting: "Waiting for DNS",
  issuing: "Issuing certificate",
  active: "Active",
  problem: "Problem",
};

// ─── Checking one domain ─────────────────────────────────────────────────────

const certMessage = (hostname: string) =>
  `DNS is right, but no certificate for ${displayHostname(hostname)} after 30 minutes. Port 443 must be open to the internet. If you added and removed this domain many times, Let's Encrypt may be making you wait (up to a week).`;

/**
 * Looks the name up now and stores what it found. Routes it once DNS points here (and writes the
 * proxy's file when that changes). Returns the row as it is afterwards.
 */
export async function checkDomain(id: string): Promise<SiteDomain | null> {
  const [row] = await db.select().from(siteDomains).where(eq(siteDomains.id, id)).limit(1);
  if (!row) return null;
  const now = deps.now();
  const e = env();
  const [lookup, server] = await Promise.all([deps.resolve(row.hostname), serverAddresses()]);
  const verdict = dnsVerdict(row.hostname, lookup, server);
  const dnsState: SiteDomainDnsState = verdict.state === "error" ? (row.dnsState === "pending" ? "pending" : row.dnsState) : verdict.state;
  const ready = dnsState === "ok" || dnsState === "proxied";
  const routed = verdict.state === "error" ? row.routed : ready;
  const dnsOkAt = ready ? row.dnsOkAt ?? now : null;

  let certState: SiteDomainCertState;
  let certExpiresAt = row.certExpiresAt;
  let certError: string | null = null;
  if (!e.tls) certState = "off";
  else if (!routed) certState = "pending";
  else if (dnsState === "proxied") certState = "cloudflare";
  else if (!row.routed) certState = "issuing"; // just routed: the proxy starts asking for the certificate now
  else {
    const probe = await deps.probeCert(row.hostname);
    if (probe.state === "issued") {
      certState = "issued";
      certExpiresAt = probe.expiresAt;
    } else if (now.getTime() - (dnsOkAt ?? now).getTime() > ISSUE_PATIENCE_MS) {
      certState = "problem";
      certError = probe.state === "unreachable" ? `Could not reach the proxy to read the certificate (${probe.error}).` : certMessage(row.hostname);
    } else certState = "issuing";
  }

  const changed = dnsState !== row.dnsState || certState !== row.certState;
  const attempts = changed ? 0 : row.checkAttempts + 1;
  const lastError = dnsState === "wrong" || verdict.state === "error" ? verdict.message : certError;
  const [after] = await db
    .update(siteDomains)
    .set({
      dnsState,
      dnsDetail: { message: verdict.message, found: verdict.found, cname: lookup.cname },
      certState,
      certExpiresAt,
      routed,
      dnsOkAt,
      lastCheckedAt: now,
      lastError,
      checkAttempts: attempts,
      nextCheckAt: new Date(now.getTime() + nextCheckDelay(dnsState, certState, attempts)),
      updatedAt: now,
    })
    .where(eq(siteDomains.id, row.id))
    .returning();
  if (routed !== row.routed || (dnsState === "proxied") !== (row.dnsState === "proxied")) await writeRoutes();
  return after ?? null;
}

/** The checks that are due, oldest first. The worker calls this about once a minute. */
export async function runDueChecks(limit = 25): Promise<{ checked: number }> {
  const now = deps.now();
  const due = await db
    .select({ id: siteDomains.id })
    .from(siteDomains)
    .where(or(isNull(siteDomains.nextCheckAt), lte(siteDomains.nextCheckAt, now)))
    .orderBy(asc(siteDomains.nextCheckAt))
    .limit(limit);
  for (const d of due) {
    try {
      await checkDomain(d.id);
    } catch (err: any) {
      // One bad check must not stop the others; try again in ten minutes.
      await db.update(siteDomains).set({ lastError: String(err?.message ?? err).slice(0, 500), nextCheckAt: new Date(now.getTime() + 10 * MIN) }).where(eq(siteDomains.id, d.id));
    }
  }
  return { checked: due.length };
}

// ─── The proxy's file ────────────────────────────────────────────────────────

/** Every routed domain of every app that has a running release. */
export async function routedSites(): Promise<RouteSite[]> {
  const rows = await db
    .select({ id: siteDomains.id, siteId: siteDomains.siteId, hostname: siteDomains.hostname, role: siteDomains.role, dnsState: siteDomains.dnsState })
    .from(siteDomains)
    .innerJoin(sites, eq(sites.id, siteDomains.siteId))
    .where(and(eq(siteDomains.routed, true), isNotNull(sites.pm2Name), ne(sites.desiredStatus, "deleted")));
  const bySite = new Map<string, RouteSite>();
  for (const r of rows) {
    const s = bySite.get(r.siteId) ?? { id: r.siteId, domains: [] };
    s.domains.push({ id: r.id, hostname: r.hostname, role: r.role, proxied: r.dnsState === "proxied" });
    bySite.set(r.siteId, s);
  }
  return [...bySite.values()];
}

let writing: Promise<unknown> = Promise.resolve();

/**
 * Writes the file Traefik's file provider reads, from the database alone (so whichever process
 * writes last, the file is complete). Unchanged content is not written again; a new file replaces
 * the old one in one step, so Traefik never reads half a file.
 */
export function writeRoutes(): Promise<{ written: boolean; file: string | null; reason?: string }> {
  const run = writing.catch(() => {}).then(async () => {
    const e = env();
    if (!e.dynamicDir) return { written: false, file: null, reason: "DK_TRAEFIK_DYNAMIC_DIR is not set" };
    const config = buildDynamicConfig(await routedSites(), e);
    const yaml = toYaml(config);
    const file = path.join(e.dynamicDir, ROUTES_FILE);
    const old = await fs.readFile(file, "utf8").catch(() => null);
    if (old === yaml) return { written: false, file };
    await fs.mkdir(e.dynamicDir, { recursive: true });
    const tmp = path.join(e.dynamicDir, `.${ROUTES_FILE}.${process.pid}.${Date.now()}.tmp`);
    await fs.writeFile(tmp, yaml, { mode: 0o644 });
    await fs.rename(tmp, file);
    return { written: true, file };
  });
  writing = run;
  return run;
}

// ─── Records to set, for the panel ───────────────────────────────────────────

/** Where the name's records live: a connected Cloudflare zone, else the registered domain. */
export function zoneFor(hostname: string, zoneNames: readonly string[]): { zone: string; known: boolean } {
  const z = zoneOf(hostname, zoneNames);
  return z ? { zone: z, known: true } : { zone: registrableDomain(hostname), known: false };
}

/** A www name whose bare domain belongs to the same app points at it by CNAME. */
export function cnameTarget(hostname: string, sameApp: readonly string[]): string | null {
  if (!hostname.startsWith("www.")) return null;
  const bare = hostname.slice(4);
  return sameApp.includes(bare) ? bare : null;
}

export function recordsToSet(hostname: string, sameApp: readonly string[], server: ServerAddresses, zoneNames: readonly string[] = []): RecordToSet[] {
  return recordsFor(hostname, { zone: zoneFor(hostname, zoneNames).zone, server, cnameTo: cnameTarget(hostname, sameApp) });
}

// ─── Cloudflare records ──────────────────────────────────────────────────────

export type CloudflareResult =
  | { status: "not-connected" }
  | { status: "no-zone"; message: string }
  | { status: "created" | "updated" | "kept"; zone: string; record: CloudflareRecord }
  | { status: "conflict"; zone: string; existing: CloudflareRecord[]; message: string }
  | { status: "error"; message: string };

async function zonesOf(conn: CloudflareSource): Promise<Array<{ id: string; name: string }>> {
  if (conn.zones) return conn.zones;
  try {
    return await conn.client.listZones();
  } catch (err) {
    // An older token from the environment may only be allowed to edit DNS in one zone.
    if (conn.envZoneId) return [];
    throw err;
  }
}

/** The zone a hostname is in, or null when Cloudflare does not hold it. */
export async function cloudflareZoneFor(conn: CloudflareSource, hostname: string): Promise<{ id: string; name: string } | null> {
  const zones = await zonesOf(conn);
  const name = zoneOf(hostname, zones.map((z) => z.name));
  if (name) return zones.find((z) => z.name === name)!;
  if (conn.envZoneId && !zones.length) return { id: conn.envZoneId, name: registrableDomain(hostname) };
  return null;
}

const sameRecord = (r: CloudflareRecord, want: RecordInput) => r.type === want.type && r.content.toLowerCase() === want.content.toLowerCase() && r.proxied === want.proxied;

/**
 * Creates or updates the DNS record of one domain in Cloudflare.
 *
 * A record Deploy King made earlier is changed in place. When the name already has records that
 * were not made here, nothing is changed unless `replace` is true (the person said yes in the panel):
 * then the first one of the right type is changed and the others are removed.
 */
export async function applyCloudflare(domainId: string, opts: { proxied: boolean; replace?: boolean }): Promise<CloudflareResult> {
  const [row] = await db.select().from(siteDomains).where(eq(siteDomains.id, domainId)).limit(1);
  if (!row) return { status: "error", message: "That domain is no longer there." };
  const conn = await cloudflareConnection();
  if (!conn) return { status: "not-connected" };
  try {
    const zone = await cloudflareZoneFor(conn, row.hostname);
    if (!zone) return { status: "no-zone", message: `${displayHostname(row.hostname)} is not in a zone this Cloudflare token can see. Set the record by hand.` };
    const sameApp = (await db.select({ hostname: siteDomains.hostname }).from(siteDomains).where(eq(siteDomains.siteId, row.siteId))).map((d) => d.hostname);
    const server = await serverAddresses();
    const want = recordsToSet(row.hostname, sameApp, server, [zone.name]).find((r) => !r.optional);
    if (!want) return { status: "error", message: "This server's public address is not known yet, so no record can be made. An admin can set it in Settings › Domains." };
    const input: RecordInput = { type: want.type, name: row.hostname, content: want.value, proxied: opts.proxied };
    const existing = await conn.client.recordsFor(zone.id, row.hostname);
    const save = async (record: CloudflareRecord, created: boolean) => {
      await db
        .update(siteDomains)
        .set({ cfZoneId: zone.id, cfRecordId: record.id, cfCreated: created, cfProxied: record.proxied, nextCheckAt: deps.now(), checkAttempts: 0, updatedAt: deps.now() })
        .where(eq(siteDomains.id, row.id));
    };

    const ours = row.cfRecordId ? existing.find((r) => r.id === row.cfRecordId) : undefined;
    const others = existing.filter((r) => r !== ours);
    if (!others.length) {
      if (ours) {
        const record = sameRecord(ours, input) ? ours : await conn.client.updateRecord(zone.id, ours.id, input);
        await save(record, row.cfCreated);
        return { status: record === ours ? "kept" : "updated", zone: zone.name, record };
      }
      const record = await conn.client.createRecord(zone.id, input);
      await save(record, true);
      return { status: "created", zone: zone.name, record };
    }
    // The name already points somewhere in Cloudflare.
    if (!ours && others.length === 1 && sameRecord(others[0]!, input)) {
      await save(others[0]!, false); // already right: remember it, but it stays theirs
      return { status: "kept", zone: zone.name, record: others[0]! };
    }
    if (!opts.replace) {
      return {
        status: "conflict",
        zone: zone.name,
        existing: others,
        message: `${displayHostname(row.hostname)} already has ${others.length === 1 ? "a record" : `${others.length} records`} in Cloudflare (${others.map((r) => `${r.type} ${r.content}`).join(", ")}). Replace ${others.length === 1 ? "it" : "them"} to point the name here?`,
      };
    }
    const keep = ours ?? others.find((r) => r.type === input.type);
    for (const r of existing) if (r !== keep) await conn.client.deleteRecord(zone.id, r.id, row.hostname);
    if (keep) {
      const record = await conn.client.updateRecord(zone.id, keep.id, input);
      // A record that was there before stays theirs: removing the domain later leaves it in Cloudflare.
      await save(record, keep === ours ? row.cfCreated : false);
      return { status: "updated", zone: zone.name, record };
    }
    const record = await conn.client.createRecord(zone.id, input);
    await save(record, true);
    return { status: "created", zone: zone.name, record };
  } catch (err) {
    return { status: "error", message: err instanceof CloudflareError ? err.message : `Cloudflare: ${String((err as any)?.message ?? err).slice(0, 200)}` };
  }
}

/** Deletes the domain's record in Cloudflare, only when Deploy King created it. Returns a problem to show, or null. */
export async function removeCloudflareRecord(row: SiteDomain): Promise<string | null> {
  if (!row.cfCreated || !row.cfZoneId || !row.cfRecordId) return null;
  const conn = await cloudflareConnection();
  if (!conn) return `The DNS record of ${displayHostname(row.hostname)} is still in Cloudflare: Cloudflare is no longer connected. Remove it there.`;
  try {
    await conn.client.deleteRecord(row.cfZoneId, row.cfRecordId, row.hostname);
    return null;
  } catch (err) {
    return `The DNS record of ${displayHostname(row.hostname)} could not be removed from Cloudflare: ${err instanceof CloudflareError ? err.message : String((err as any)?.message ?? err)}`;
  }
}

/** All domains of some apps, primary first. */
export async function domainsOf(siteIds: string[]): Promise<SiteDomain[]> {
  if (!siteIds.length) return [];
  const rows = await db.select().from(siteDomains).where(inArray(siteDomains.siteId, siteIds)).orderBy(asc(siteDomains.createdAt));
  const rank = { primary: 0, alias: 1, redirect: 2 } as const;
  return rows.sort((a, b) => rank[a.role] - rank[b.role] || a.hostname.localeCompare(b.hostname));
}
