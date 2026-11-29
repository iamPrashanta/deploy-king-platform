// Custom domains through the API, against a real EMPTY database (run by freshdb.sh, or on any machine with
// PostgreSQL by datalocal.sh). Nothing leaves the machine: DNS answers come from a table in this file, the
// certificate check is a stand-in, and Cloudflare is a fake API in memory. The proxy's routes file is written
// to a temporary folder and read back.
//   PG=postgres://postgres:postgres@127.0.0.1:5432 bash tests/local/checks/datalocal.sh domainflow.ts
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

async function main() {
  const root = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dk-domains-"));
  Object.assign(process.env, {
    MASTER_KEY: process.env.MASTER_KEY || "b2".repeat(32), // test key, this run only
    DK_TRAEFIK_DYNAMIC_DIR: tmp,
    DBBKP_TLS: "true",
    DBBKP_PUBLIC_IP: "100.27.224.143",
    DBBKP_DETECT_PUBLIC_IP: "false",
    PANEL_DOMAIN: "portal.example.com",
    DBBKP_BASE_DOMAIN: "apps.example.net",
  });
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUDFLARE_ZONE_ID;

  let failed = 0;
  const pass = (ok: unknown, label: string, extra = "") => { if (!ok) failed++; console.log((ok ? "PASS  " : "FAIL  ") + label + (extra ? "  | " + extra : "")); };
  const code = async (p: Promise<unknown>) => p.then(() => "OK", (e: any) => e?.code ?? String(e?.message).slice(0, 80));
  const msg = async (p: Promise<unknown>) => p.then(() => "OK", (e: any) => String(e?.message));

  // ── queues: in-memory stand-ins (nothing here needs Redis) ──
  const queues: any = await import(root + "/src/queues");
  const queued: string[] = [];
  for (const q of Object.values(queues) as any[]) {
    q.on?.("error", () => {});
    Object.assign(q, { add: async (name: string) => { queued.push(name); return {}; } });
  }

  // ── DNS, the certificate and Cloudflare: all fake ──
  const dom: any = await import("@dbbkp/domains");
  const dns = new Map<string, { a?: string[]; aaaa?: string[] }>();
  const issued = new Set<string>();
  let clock = new Date("2026-11-29T10:00:00Z");
  dom.setDomainDeps({
    resolve: async (h: string) => ({ a: dns.get(h)?.a ?? [], aaaa: dns.get(h)?.aaaa ?? [], cname: null, error: null }),
    probeCert: async (h: string) => (issued.has(h) ? { state: "issued", expiresAt: new Date("2027-02-27T10:00:00Z") } : { state: "default" }),
    now: () => clock,
  });
  const TOKEN = "cf-test-token-0123456789abcdefABCDEF";
  const ZONE = "0123456789abcdef0123456789abcdef";
  type Rec = { id: string; type: string; name: string; content: string; proxied: boolean; ttl: number; comment: string | null };
  const cfRecords: Rec[] = [{ id: "a".repeat(32), type: "A", name: "shop.example.com", content: "203.0.113.5", proxied: false, ttl: 1, comment: "made by hand" }];
  const cfCalls: string[] = [];
  let n = 0;
  const reply = (result: any, status = 200) => new Response(JSON.stringify({ success: status < 300, errors: status < 300 ? [] : [{ code: 10000, message: "Authentication error" }], result, result_info: { total_pages: 1 } }), { status });
  dom.setCloudflareFetch((async (url: URL, init: any) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    cfCalls.push(`${method} ${u.pathname}`);
    if (init?.headers?.authorization !== `Bearer ${TOKEN}`) return reply(null, 401);
    if (u.pathname === "/client/v4/zones") return reply([{ id: ZONE, name: "example.com", status: "active" }]);
    const m = u.pathname.match(/^\/client\/v4\/zones\/([a-f0-9]{32})\/dns_records(?:\/([a-f0-9]{32}))?$/);
    if (!m || m[1] !== ZONE) return reply(null, 404);
    const body = init?.body ? JSON.parse(init.body) : null;
    if (method === "GET") return reply(cfRecords.filter((r) => r.name === u.searchParams.get("name")));
    if (method === "POST") {
      const r: Rec = { id: (++n).toString(16).padStart(32, "c"), type: body.type, name: body.name, content: body.content, proxied: body.proxied, ttl: 1, comment: body.comment ?? null };
      cfRecords.push(r);
      return reply(r);
    }
    const i = cfRecords.findIndex((r) => r.id === m[2]);
    if (i < 0) return reply(null, 404);
    if (method === "PATCH") {
      Object.assign(cfRecords[i]!, { type: body.type, content: body.content, proxied: body.proxied });
      return reply(cfRecords[i]);
    }
    cfRecords.splice(i, 1);
    return reply({ id: m[2] });
  }) as any);

  // ── people and apps ──
  const { appRouter } = await import(root + "/src/trpc/index");
  const { TOOL_BY_NAME } = await import(root + "/src/mcp/tools");
  const { db, users, sites, siteAccess, siteDomains, platformSettings } = await import("@dbbkp/db");
  const { eq } = await import("drizzle-orm");
  const { issueSession } = await import(root + "/src/services/team");
  const jwt = (await import("jsonwebtoken")).default;
  const bcrypt = (await import("bcryptjs")).default;
  const mk = async (username: string, role: string, extra: any = {}) => (await db.insert(users).values({ email: username + "@t.local", username, passwordHash: await bcrypt.hash("x".repeat(14), 4), role, ...extra }).returning())[0];
  const as = async (u: any) => { const s = await issueSession(u); const p: any = jwt.decode(s.token); return appRouter.createCaller({ user: { sub: u.id, sid: p.sid, username: u.username, role: u.role, mustChangePassword: false }, ip: "10.0.0.1" }); };
  const ownerRow = await mk("owner", "admin"), devRow = await mk("dev", "user", { teamRole: "developer" }), viewRow = await mk("view", "user", { teamRole: "viewer" });
  const site = async (domain: string) => (await db.insert(sites).values({ userId: ownerRow.id, domain, type: "node", docRoot: "/var/www/sites/" + domain, source: "image", image: "x:y", status: "active", currentTag: "dbbkp-site-x:1", port: 3000, pm2Name: "dbbkp-site-" + domain.split(".")[0] }).returning())[0];
  const A = await site("blog.apps.example.net"), B = await site("shop.apps.example.net");
  await db.insert(siteAccess).values([{ siteId: A.id, userId: devRow.id }, { siteId: A.id, userId: viewRow.id }]);
  const owner = await as(ownerRow), dev = await as(devRow), view = await as(viewRow);
  const routes = () => { try { return fs.readFileSync(path.join(tmp, dom.ROUTES_FILE), "utf8"); } catch { return ""; } };
  const byName = (list: any[], h: string) => list.find((d) => d.hostname === h);

  // ── Settings › Domains: Cloudflare ──
  const zones: any = await owner.domains.cloudflareConnect({ token: TOKEN });
  pass(zones.zones.length === 1 && zones.zones[0].name === "example.com", "an admin connects Cloudflare: the token is checked and its zones are listed");
  const stored = JSON.stringify((await db.select().from(platformSettings).where(eq(platformSettings.key, "domains")))[0]?.value);
  const settings: any = await owner.domains.settings();
  pass(!stored.includes(TOKEN) && !JSON.stringify(settings).includes(TOKEN) && settings.cloudflare.hint === "…CDEF", "the token is stored encrypted and never shown again (only its last four characters)");
  pass((await code(dev.domains.cloudflareConnect({ token: TOKEN }))) === "FORBIDDEN" && (await code(dev.domains.settings())) === "FORBIDDEN", "only admins see or change the Cloudflare connection");
  pass((await msg(owner.domains.cloudflareConnect({ token: "wrong-token-0123456789abcdef" }))).includes("did not accept this token"), "a wrong token is refused with a sentence");

  // ── who may, and what is refused ──
  pass((await code(view.domains.add({ siteId: A.id, hostname: "example.com" }))) === "FORBIDDEN", "a viewer cannot add a domain");
  pass((await code(dev.domains.add({ siteId: B.id, hostname: "example.com" }))) === "NOT_FOUND" && (await code(dev.domains.list({ siteId: B.id }))) === "NOT_FOUND", "an app that was not shared does not exist for a developer");
  pass((await msg(dev.domains.add({ siteId: A.id, hostname: "*.example.com" }))).includes("Wildcard domains (*.example.com) are not supported yet"), "a wildcard is refused, and the reason says so plainly");
  pass((await msg(dev.domains.add({ siteId: A.id, hostname: "portal.example.com" }))).includes("address of this panel"), "the panel's own address is refused");
  pass((await msg(dev.domains.add({ siteId: A.id, hostname: "shop.apps.example.net" }))).includes("another app"), "another app's own address is refused");
  pass((await msg(dev.domains.add({ siteId: A.id, hostname: "10.0.0.5" }))).includes("not an IP address"), "an IP address is refused");
  const pv: any = await dev.domains.preview({ siteId: A.id, hostname: "https://Example.com/" });
  pass(pv.ok && pv.hostname === "example.com" && pv.partner === "www.example.com" && pv.cloudflareZone === "example.com", "the add form learns the www name and that Cloudflare holds the domain", JSON.stringify(pv));

  // ── add example.com: www comes with it, Cloudflare gets the records, nothing is routed yet ──
  const added: any = await dev.domains.add({ siteId: A.id, hostname: "example.com" });
  const apex = byName(added.domains, "example.com"), www = byName(added.domains, "www.example.com");
  pass(apex?.role === "primary" && www?.role === "redirect" && www.redirectsTo === "example.com", "adding example.com also adds www.example.com, which redirects to it");
  pass(apex.status === "waiting" && apex.statusText === "Waiting for DNS" && www.status === "waiting", "while DNS does not point here, both wait for DNS");
  const cfA = cfRecords.find((r) => r.name === "example.com"), cfW = cfRecords.find((r) => r.name === "www.example.com");
  pass(cfA?.type === "A" && cfA.content === "100.27.224.143" && cfA.comment === "Created by Deploy King" && cfW?.type === "CNAME" && cfW.content === "example.com", "with Cloudflare connected the A and the CNAME record are made there", JSON.stringify(cfRecords));
  pass(added.cloudflare.every((c: any) => c.status === "created") && apex.cloudflare?.created === true, "and they are remembered as made by Deploy King");
  pass(apex.records[0].text === "A record, name @, value 100.27.224.143" && www.records[0].text === "CNAME record, name www, value example.com", "the records to set are written out in plain words", JSON.stringify([apex.records, www.records]));
  pass(!routes().includes("example.com"), "the proxy is not told about a name before its DNS points here (no certificate is asked for)");

  // ── DNS flips: routed, certificate on its way, then active ──
  dns.set("example.com", { a: ["100.27.224.143"] });
  dns.set("www.example.com", { a: ["100.27.224.143"] });
  const c1: any = await dev.domains.check({ id: apex.id });
  pass(c1.domain.status === "issuing" && c1.domain.statusText === "Issuing certificate", "Check again: DNS is right, the certificate is being issued", c1.domain.message);
  const file1 = routes();
  pass(file1.includes('rule: "Host(`example.com`)"') && file1.includes('certResolver: "letsencrypt"') && file1.includes('service: "site-' + A.id.slice(0, 8) + '@docker"'), "now the proxy routes example.com to the app's container, with a certificate from Let's Encrypt");
  issued.add("example.com");
  clock = new Date(clock.getTime() + 2 * 60_000);
  const c2: any = await dev.domains.check({ id: apex.id });
  pass(c2.domain.status === "active" && c2.domain.certState === "issued", "once the proxy holds a real certificate, the domain is Active");
  await dev.domains.check({ id: www.id });
  const file2 = routes();
  pass(/replacement: "https:\/\/example\.com\$\{1\}"/.test(file2) && file2.includes('service: "noop@internal"') && file2.includes('rule: "Host(`www.example.com`)"'), "www.example.com answers with a redirect to example.com that keeps the path (and has its own certificate router)");

  // ── the schedule backs off while a name waits ──
  const waitRes: any = await dev.domains.add({ siteId: A.id, hostname: "blog.other.org" });
  const blog = byName(waitRes.domains, "blog.other.org");
  pass(waitRes.cloudflare.every((c: any) => c.status === "no-zone") && blog.records[0].text === "A record, name blog, value 100.27.224.143" && !waitRes.added.some((d: any) => d.hostname === "www.blog.other.org"), "a name outside the Cloudflare zones gets the records to set by hand, and no www name", JSON.stringify(blog.records));
  const delays: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [row] = await db.select().from(siteDomains).where(eq(siteDomains.id, blog.id));
    clock = new Date(row!.nextCheckAt!.getTime() + 1000);
    await dom.runDueChecks();
    const [after] = await db.select().from(siteDomains).where(eq(siteDomains.id, blog.id));
    delays.push(Math.round((after!.nextCheckAt!.getTime() - clock.getTime()) / 60_000));
  }
  pass(delays.join(",") === "2,5,10,30", "the worker checks a waiting name again after 1, 2, 5, 10, 30 minutes…", delays.join(","));
  dns.set("blog.other.org", { a: ["203.0.113.77"] });
  const wrong: any = await dev.domains.check({ id: blog.id });
  pass(wrong.domain.status === "problem" && wrong.domain.message.includes("It must point to 100.27.224.143"), "pointing elsewhere is a Problem that says where it must point", wrong.domain.message);

  // ── a record that is already there in Cloudflare ──
  const shop: any = await dev.domains.add({ siteId: A.id, hostname: "shop.example.com" });
  const conflict = shop.cloudflare.find((c: any) => c.hostname === "shop.example.com");
  pass(conflict?.status === "conflict" && conflict.message.includes("A 203.0.113.5") && cfRecords.find((r) => r.name === "shop.example.com")?.content === "203.0.113.5", "a name that already has a record in Cloudflare is shown and left alone until the user says so", conflict?.message);
  const shopRow = byName(shop.domains, "shop.example.com");
  const rep: any = await dev.domains.setDns({ id: shopRow.id, replace: true, proxied: true });
  const shopCf = cfRecords.filter((r) => r.name === "shop.example.com");
  pass(rep.result.status === "updated" && shopCf.length === 1 && shopCf[0]!.content === "100.27.224.143" && shopCf[0]!.proxied && shopCf[0]!.comment === "made by hand", "Replace changes that record in place, proxied through Cloudflare");
  dns.set("shop.example.com", { a: ["104.21.32.1"] });
  const prox: any = await dev.domains.check({ id: shopRow.id });
  pass(prox.domain.status === "active" && prox.domain.certState === "cloudflare" && /Host\(`shop\.example\.com`\)"\n\s+entryPoints:\n\s+- "websecure"\n\s+service: "site-[0-9a-f]{8}@docker"\n\s+tls: \{\}/.test(routes()), "behind Cloudflare's proxy it is Active and no Let's Encrypt certificate is asked for");
  await dev.domains.remove({ id: shopRow.id });
  pass(cfRecords.some((r) => r.name === "shop.example.com"), "removing it leaves that record in Cloudflare: Deploy King did not create it");

  // ── primary and redirect ──
  await dev.domains.makePrimary({ id: www.id });
  let list: any = await dev.domains.list({ siteId: A.id });
  pass(byName(list.domains, "www.example.com").role === "primary" && byName(list.domains, "example.com").role === "redirect" && /replacement: "https:\/\/www\.example\.com\$\{1\}"/.test(routes()), "Make primary turns the pair round: example.com now redirects to www");
  await dev.domains.makePrimary({ id: apex.id });
  await dev.domains.setRole({ id: www.id, role: "alias" });
  pass(!/replacement/.test(routes()) && (await msg(dev.domains.setRole({ id: apex.id, role: "redirect" }))).includes("primary domain"), "a name can also serve the app as it is; the primary cannot redirect");
  await dev.domains.setRole({ id: www.id, role: "redirect" });
  pass(/replacement: "https:\/\/example\.com\$\{1\}"/.test(routes()), "and back to a redirect");

  // ── one hostname, one app ──
  pass((await msg(owner.domains.add({ siteId: B.id, hostname: "example.com" }))).includes("already used by another app"), "a name on one app cannot be added to another");
  pass((await code(owner.sites.update({ id: B.id, domain: "www.example.com" }))) === "CONFLICT", "nor become another app's own address");

  // ── the assistant (MCP tools) ──
  const t = { caller: dev, user: { sub: devRow.id, username: "dev", role: "user" } };
  const mcpAdd: any = await TOOL_BY_NAME.get("add_domain")!.run({ app: "blog", domain: "docs.example.com", www: true }, t as any);
  pass(mcpAdd.added.length === 1 && mcpAdd.added[0].domain === "docs.example.com" && mcpAdd.cloudflare[0].result === "created" && mcpAdd.added[0].recordsToCreate[0] === "A record, name docs, value 100.27.224.143", "add_domain: \"attach docs.example.com to my blog\" works from chat", JSON.stringify(mcpAdd));
  const mcpList: any = await TOOL_BY_NAME.get("list_domains")!.run({ app: "blog" }, t as any);
  pass(mcpList.domains.some((d: any) => d.domain === "example.com" && d.status === "Active"), "list_domains shows each name's status in words");
  const mcpRm: any = await TOOL_BY_NAME.get("remove_domain")!.run({ app: "blog", domain: "docs.example.com" }, t as any);
  pass(mcpRm.cloudflareRecordDeleted && !cfRecords.some((r) => r.name === "docs.example.com"), "remove_domain removes it, and the record Deploy King made");

  // ── remove: the records we made go, the next name becomes primary ──
  const rm: any = await dev.domains.remove({ id: apex.id });
  pass(rm.cloudflareRecordDeleted && !cfRecords.some((r) => r.name === "example.com") && byName(rm.domains, "www.example.com").role === "primary", "removing example.com deletes its Cloudflare record, and www.example.com becomes primary");
  pass(!routes().includes("Host(`example.com`)") && routes().includes("Host(`www.example.com`)") && queued.length === 0, "the proxy stops routing it at once; the app was not restarted (no deploy was queued)");
  await dev.domains.remove({ id: www.id });
  pass(!cfRecords.some((r) => r.name === "www.example.com") && cfRecords.length === 1, "removing www deletes its CNAME too; only the hand-made record is left", JSON.stringify(cfRecords.map((r) => r.name)));
  pass(!cfCalls.some((c) => c.startsWith("DELETE") && c.endsWith("a".repeat(32))), "the hand-made record was never deleted");

  // ── disconnect ──
  await owner.domains.cloudflareDisconnect();
  const after: any = await owner.domains.settings();
  pass(!after.cloudflare.connected && !(await dev.domains.list({ siteId: A.id }) as any).cloudflare.connected, "Disconnect: domains keep working with records set by hand");

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? `${failed} FAILED` : "custom domains: everything holds");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("CRASH", e); process.exit(1); });
