import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { and, eq, ne } from "drizzle-orm";
import { db, siteDomains, sites, type SiteDomain } from "@dbbkp/db";
import { logAudit } from "@dbbkp/audit";
import {
  STATUS_TEXT,
  applyCloudflare,
  checkDomain,
  cloudflareConnection,
  cloudflareZoneFor,
  connectCloudflare,
  disconnectCloudflare,
  displayHostname,
  domainStatus,
  domainsOf,
  isWwwPair,
  parseHostname,
  readDomainSettings,
  recordsToSet,
  removeCloudflareRecord,
  saveServerAddresses,
  serverAddresses,
  writeRoutes,
  wwwPartner,
  CloudflareError,
  type CloudflareResult,
  type ServerAddressInfo,
} from "@dbbkp/domains";
import { router, protectedProcedure, permissionProcedure, adminProcedure, type Context } from "../trpc";
import { PERMISSIONS } from "../../utils/rbac";
import { requireSite } from "../../services/team";
import { BASE_DOMAIN, TLS_ENABLED, publicAppUrl } from "../../config";

/**
 * Custom domains of an app (the Domains tab), and Settings › Domains (Cloudflare, this server's address).
 * The app's own address, <name>.<base domain>, is not one of these and always keeps working.
 */

const MAX_PER_APP = 50;
const siteInput = z.object({ siteId: z.string().uuid() });
const idInput = z.object({ id: z.string().uuid() });
const hostnameInput = z.string().max(300);

const bad = (message: string) => new TRPCError({ code: "BAD_REQUEST", message });

/** Names that are the panel's own address. */
function panelHosts(): string[] {
  const out = new Set<string>();
  const add = (v: string | undefined) => {
    const p = parseHostname(v ?? "");
    if (p.ok) out.add(p.hostname);
  };
  add(process.env.PANEL_DOMAIN);
  for (const u of [process.env.PUBLIC_API_URL, process.env.PANEL_URL, process.env.PUBLIC_PANEL_URL]) {
    try {
      if (u) add(new URL(u).hostname);
    } catch {
      // not a URL
    }
  }
  return [...out];
}

/** Why this hostname cannot be added to this app, or null. */
async function unavailable(hostname: string, siteId: string): Promise<string | null> {
  const name = displayHostname(hostname);
  if (panelHosts().includes(hostname)) return `${name} is the address of this panel. Use another name for the app.`;
  if (hostname === BASE_DOMAIN) return `${name} is this server's base domain. Use a name under it, or another domain.`;
  const [builtIn] = await db.select({ id: sites.id }).from(sites).where(eq(sites.domain, hostname)).limit(1);
  if (builtIn) return builtIn.id === siteId ? `${name} is already this app's own address.` : `${name} is already used by another app.`;
  const [taken] = await db.select({ siteId: siteDomains.siteId }).from(siteDomains).where(eq(siteDomains.hostname, hostname)).limit(1);
  if (taken) return taken.siteId === siteId ? `${name} is already on this app.` : `${name} is already used by another app.`;
  return null;
}

function checkName(input: string): string {
  const p = parseHostname(input);
  if ("problem" in p) throw bad(p.problem);
  return p.hostname;
}

async function zoneNames(): Promise<string[]> {
  const s = await readDomainSettings();
  return s.cloudflare?.zones.map((z) => z.name) ?? [];
}

function view(d: SiteDomain, all: SiteDomain[], server: ServerAddressInfo, zones: string[]) {
  const status = domainStatus(d);
  const sameApp = all.filter((x) => x.siteId === d.siteId).map((x) => x.hostname);
  return {
    id: d.id,
    hostname: d.hostname,
    display: displayHostname(d.hostname),
    url: publicAppUrl(d.hostname),
    role: d.role,
    status,
    statusText: STATUS_TEXT[status],
    message: d.lastError ?? d.dnsDetail?.message ?? null,
    dnsState: d.dnsState,
    certState: d.certState,
    certExpiresAt: d.certExpiresAt,
    found: d.dnsDetail?.found ?? [],
    records: recordsToSet(d.hostname, sameApp, server, zones),
    redirectsTo: d.role === "redirect" ? all.find((x) => x.siteId === d.siteId && x.role === "primary")?.hostname ?? null : null,
    lastCheckedAt: d.lastCheckedAt,
    nextCheckAt: d.nextCheckAt,
    cloudflare: d.cfRecordId ? { created: d.cfCreated, proxied: d.cfProxied } : null,
    createdAt: d.createdAt,
  };
}

async function listFor(siteId: string) {
  const [rows, server, zones] = await Promise.all([domainsOf([siteId]), serverAddresses(), zoneNames()]);
  return rows.map((d) => view(d, rows, server, zones));
}

async function ownDomain(ctx: Context, id: string) {
  const [d] = await db.select().from(siteDomains).where(eq(siteDomains.id, id)).limit(1);
  if (!d) throw new TRPCError({ code: "NOT_FOUND", message: "Domain not found" });
  const site = await requireSite(ctx.user!, d.siteId); // not found when the caller cannot see the app
  return { d, site };
}

/**
 * When the primary goes, the next name takes its place: its www partner first (example.com and
 * www.example.com are one site to people), then another name that serves the app, then any.
 */
async function promoteNext(siteId: string, removed: string) {
  const rest = await domainsOf([siteId]);
  if (!rest.length || rest.some((d) => d.role === "primary")) return;
  const pick = rest.find((d) => isWwwPair(d.hostname, removed)) ?? rest.find((d) => d.role === "alias" && !d.hostname.startsWith("www.")) ?? rest.find((d) => d.role === "alias") ?? rest[0]!;
  await db.update(siteDomains).set({ role: "primary", updatedAt: new Date() }).where(eq(siteDomains.id, pick.id));
}

function panelOnly(ctx: Context) {
  if (ctx.apiToken) throw new TRPCError({ code: "FORBIDDEN", message: "Cloudflare can only be connected in the panel, under Settings › Domains." });
}

const cfError = (err: unknown) =>
  err instanceof CloudflareError ? bad(err.message) : new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Could not talk to Cloudflare. Try again." });

export const domainsRouter = router({
  // ─── An app's domains ─────────────────────────────────────────────────────
  list: protectedProcedure.input(siteInput).query(async ({ input, ctx }) => {
    const site = await requireSite(ctx.user!, input.siteId);
    const [domains, server, conn] = await Promise.all([listFor(site.id), serverAddresses(), cloudflareConnection().catch(() => null)]);
    return {
      builtIn: { hostname: site.domain, url: publicAppUrl(site.domain) },
      tls: TLS_ENABLED,
      server: { ipv4: server.ipv4, ipv6: server.ipv6, known: server.ipv4.length + server.ipv6.length > 0 },
      cloudflare: { connected: !!conn, source: conn?.source ?? null },
      domains,
    };
  }),

  /** What adding this name would do: is it valid and free, which www name goes with it, does Cloudflare hold it. */
  preview: protectedProcedure.input(z.object({ siteId: z.string().uuid(), hostname: hostnameInput })).query(async ({ input, ctx }) => {
    const site = await requireSite(ctx.user!, input.siteId);
    const p = parseHostname(input.hostname);
    if ("problem" in p) return { ok: false as const, problem: p.problem };
    const problem = await unavailable(p.hostname, site.id);
    if (problem) return { ok: false as const, problem };
    const zones = await zoneNames();
    const partner = wwwPartner(p.hostname, zones);
    const partnerProblem = partner ? await unavailable(partner, site.id) : null;
    let cloudflareZone: string | null = null;
    const conn = await cloudflareConnection().catch(() => null);
    if (conn) cloudflareZone = (await cloudflareZoneFor(conn, p.hostname).catch(() => null))?.name ?? null;
    return { ok: true as const, hostname: p.hostname, display: p.unicode, partner: partner && !partnerProblem ? partner : null, partnerDisplay: partner ? displayHostname(partner) : null, partnerProblem, cloudflareZone };
  }),

  add: permissionProcedure(PERMISSIONS.SITE_DEPLOY)
    .input(
      z.object({
        siteId: z.string().uuid(),
        hostname: hostnameInput,
        /** Also add the www name (or the bare one, when www.… was typed), redirecting to this one. */
        www: z.boolean().default(true),
        /** Cloudflare only: send visitors through Cloudflare's proxy. */
        proxied: z.boolean().default(false),
        /** Cloudflare only: replace records the name already has there. */
        replace: z.boolean().default(false),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const site = await requireSite(ctx.user!, input.siteId);
      const hostname = checkName(input.hostname);
      const problem = await unavailable(hostname, site.id);
      if (problem) throw new TRPCError({ code: "CONFLICT", message: problem });
      const existing = await domainsOf([site.id]);
      if (existing.length >= MAX_PER_APP) throw bad(`An app can have ${MAX_PER_APP} domains at most.`);

      const zones = await zoneNames();
      const partner = input.www ? wwwPartner(hostname, zones) : null;
      const skipped: Array<{ hostname: string; reason: string }> = [];
      let withPartner = false;
      if (partner) {
        const why = await unavailable(partner, site.id);
        if (!why) withPartner = true;
        else if (!why.endsWith("already on this app.")) skipped.push({ hostname: partner, reason: why });
      }

      const hasPrimary = existing.some((d) => d.role === "primary");
      const now = new Date();
      const rows = [
        { hostname, role: hasPrimary ? ("alias" as const) : ("primary" as const) },
        ...(withPartner ? [{ hostname: partner!, role: "redirect" as const }] : []),
      ];
      let added: SiteDomain[];
      try {
        added = await db
          .insert(siteDomains)
          .values(rows.map((r) => ({ siteId: site.id, hostname: r.hostname, role: r.role, certState: TLS_ENABLED ? ("pending" as const) : ("off" as const), nextCheckAt: now, createdBy: ctx.user!.sub })))
          .returning();
      } catch (err: any) {
        if (err?.code === "23505") throw new TRPCError({ code: "CONFLICT", message: `${displayHostname(hostname)} was just added somewhere else.` });
        throw err;
      }

      // Cloudflare: make the records now, when the name is in a connected zone.
      const cloudflare: Array<{ hostname: string } & CloudflareResult> = [];
      if (await cloudflareConnection().catch(() => null)) {
        // The bare name first, so a www CNAME points at a name that exists.
        for (const d of [...added].sort((a, b) => a.hostname.length - b.hostname.length)) {
          const r = await applyCloudflare(d.id, { proxied: input.proxied, replace: input.replace });
          if (r.status !== "not-connected") cloudflare.push({ hostname: d.hostname, ...r });
        }
      }
      // Look the names up straight away; most people set DNS before they add the domain.
      await Promise.all(added.map((d) => checkDomain(d.id).catch(() => null)));

      logAudit("domain_add", {
        actorId: ctx.user!.sub,
        targetId: site.id,
        targetType: "site",
        targetName: site.domain,
        metadata: { hostnames: added.map((d) => d.hostname), cloudflare: cloudflare.map((c) => ({ hostname: c.hostname, status: c.status })) },
        ip: ctx.ip ?? undefined,
      });
      const domains = await listFor(site.id);
      return { added: domains.filter((d) => added.some((a) => a.id === d.id)), skipped, cloudflare, domains };
    }),

  remove: permissionProcedure(PERMISSIONS.SITE_DEPLOY)
    .input(idInput)
    .mutation(async ({ input, ctx }) => {
      const { d, site } = await ownDomain(ctx, input.id);
      const cloudflareProblem = await removeCloudflareRecord(d);
      await db.delete(siteDomains).where(eq(siteDomains.id, d.id));
      if (d.role === "primary") await promoteNext(site.id, d.hostname);
      await writeRoutes();
      logAudit("domain_remove", {
        actorId: ctx.user!.sub,
        targetId: site.id,
        targetType: "site",
        targetName: site.domain,
        metadata: { hostname: d.hostname, cloudflareRecordDeleted: d.cfCreated && !cloudflareProblem },
        ip: ctx.ip ?? undefined,
      });
      return { removed: d.hostname, cloudflareRecordDeleted: !!(d.cfCreated && d.cfRecordId && !cloudflareProblem), warning: cloudflareProblem, domains: await listFor(site.id) };
    }),

  makePrimary: permissionProcedure(PERMISSIONS.SITE_DEPLOY)
    .input(idInput)
    .mutation(async ({ input, ctx }) => {
      const { d, site } = await ownDomain(ctx, input.id);
      if (d.role !== "primary") {
        const now = new Date();
        const [old] = await db.select().from(siteDomains).where(and(eq(siteDomains.siteId, site.id), eq(siteDomains.role, "primary"))).limit(1);
        // The www pair turns round: the old primary now sends visitors to the new one.
        if (old) await db.update(siteDomains).set({ role: isWwwPair(old.hostname, d.hostname) ? "redirect" : "alias", updatedAt: now }).where(eq(siteDomains.id, old.id));
        await db.update(siteDomains).set({ role: "primary", updatedAt: now }).where(eq(siteDomains.id, d.id));
        await writeRoutes();
        logAudit("domain_change", { actorId: ctx.user!.sub, targetId: site.id, targetType: "site", targetName: site.domain, metadata: { hostname: d.hostname, role: "primary" }, ip: ctx.ip ?? undefined });
      }
      return { domains: await listFor(site.id) };
    }),

  /** alias: also serves the app. redirect: sends visitors to the primary domain, keeping the path. */
  setRole: permissionProcedure(PERMISSIONS.SITE_DEPLOY)
    .input(z.object({ id: z.string().uuid(), role: z.enum(["alias", "redirect"]) }))
    .mutation(async ({ input, ctx }) => {
      const { d, site } = await ownDomain(ctx, input.id);
      if (d.role === "primary") throw bad("This is the primary domain. Make another domain primary first.");
      if (d.role !== input.role) {
        await db.update(siteDomains).set({ role: input.role, updatedAt: new Date() }).where(eq(siteDomains.id, d.id));
        await writeRoutes();
        logAudit("domain_change", { actorId: ctx.user!.sub, targetId: site.id, targetType: "site", targetName: site.domain, metadata: { hostname: d.hostname, role: input.role }, ip: ctx.ip ?? undefined });
      }
      return { domains: await listFor(site.id) };
    }),

  /** "Check again": looks the name up now instead of waiting for the next scheduled check. */
  check: permissionProcedure(PERMISSIONS.SITE_DEPLOY)
    .input(idInput)
    .mutation(async ({ input, ctx }) => {
      const { d, site } = await ownDomain(ctx, input.id);
      await checkDomain(d.id);
      const domains = await listFor(site.id);
      return { domain: domains.find((x) => x.id === d.id)!, domains };
    }),

  /** Cloudflare: create or fix this domain's DNS record. `replace` answers "the name already has records there". */
  setDns: permissionProcedure(PERMISSIONS.SITE_DEPLOY)
    .input(z.object({ id: z.string().uuid(), proxied: z.boolean().default(false), replace: z.boolean().default(false) }))
    .mutation(async ({ input, ctx }) => {
      const { d, site } = await ownDomain(ctx, input.id);
      const result = await applyCloudflare(d.id, { proxied: input.proxied, replace: input.replace });
      if (result.status === "not-connected") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Cloudflare is not connected. An admin can connect it in Settings › Domains." });
      if (result.status === "no-zone" || result.status === "error") throw bad(result.message);
      if (result.status !== "conflict") {
        await checkDomain(d.id).catch(() => null);
        logAudit("dns_create", { actorId: ctx.user!.sub, targetId: site.id, targetType: "site", targetName: site.domain, metadata: { hostname: d.hostname, status: result.status, proxied: input.proxied, replaced: input.replace }, ip: ctx.ip ?? undefined });
      }
      return { result, domains: await listFor(site.id) };
    }),

  // ─── Settings › Domains (admins) ──────────────────────────────────────────
  settings: adminProcedure.query(async () => {
    const [s, server] = await Promise.all([readDomainSettings(), serverAddresses()]);
    const envToken = !!process.env.CLOUDFLARE_API_TOKEN?.trim();
    return {
      cloudflare: s.cloudflare
        ? { connected: true, source: "panel" as const, hint: s.cloudflare.hint, verifiedAt: s.cloudflare.verifiedAt, zones: s.cloudflare.zones.map((z) => ({ name: z.name, status: z.status })) }
        : { connected: envToken, source: envToken ? ("env" as const) : null, hint: null, verifiedAt: null, zones: [] as Array<{ name: string; status: string }> },
      server,
      tls: TLS_ENABLED,
      routing: !!process.env.DK_TRAEFIK_DYNAMIC_DIR,
    };
  }),

  cloudflareConnect: adminProcedure.input(z.object({ token: z.string().min(1).max(300) })).mutation(async ({ input, ctx }) => {
    panelOnly(ctx);
    let zones;
    try {
      zones = await connectCloudflare(input.token, ctx.user!.sub);
    } catch (err) {
      throw cfError(err);
    }
    // Never the token: only that one was saved and how many zones it sees.
    logAudit("cloudflare_connect", { actorId: ctx.user!.sub, targetType: "settings", targetName: "cloudflare", metadata: { zones: zones.length }, ip: ctx.ip ?? undefined });
    return { zones: zones.map((z) => ({ name: z.name, status: z.status })) };
  }),

  cloudflareDisconnect: adminProcedure.mutation(async ({ ctx }) => {
    panelOnly(ctx);
    await disconnectCloudflare(ctx.user!.sub);
    logAudit("cloudflare_disconnect", { actorId: ctx.user!.sub, targetType: "settings", targetName: "cloudflare", ip: ctx.ip ?? undefined });
    return { connected: false, envFallback: !!process.env.CLOUDFLARE_API_TOKEN?.trim() };
  }),

  /** The addresses domains must point to. Empty lists go back to finding them by themselves. */
  setServerAddress: adminProcedure
    .input(z.object({ ipv4: z.array(z.string().max(64)).max(4), ipv6: z.array(z.string().max(64)).max(4) }))
    .mutation(async ({ input, ctx }) => {
      panelOnly(ctx);
      try {
        await saveServerAddresses({ ipv4: input.ipv4 ?? [], ipv6: input.ipv6 ?? [] }, ctx.user!.sub);
      } catch (err: any) {
        throw bad(err.message);
      }
      // Everything that is not right yet is looked at again with the new address.
      await db.update(siteDomains).set({ nextCheckAt: new Date(), checkAttempts: 0 }).where(ne(siteDomains.dnsState, "ok"));
      return serverAddresses();
    }),
});
