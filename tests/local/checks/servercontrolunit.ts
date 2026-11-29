// Server control (apps/api/src/services/serverControl.ts) against a stand-in control server that
// signs real tickets. No database, Redis or network is used.
//   cd apps/api && npx tsx ../../tests/local/checks/servercontrolunit.ts
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { createRequire } from "node:module";

async function main() {
  const root = process.cwd(); // apps/api
  const from = (m: string) => createRequire(path.join(root, "package.json")).resolve(m);
  process.env.DATABASE_URL ||= "postgres://nobody:nothing@127.0.0.1:1/none"; // audit rows fail quietly
  delete process.env.DESKTOP_MODE;
  const setEnv = (e: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(e)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  };
  const GOOD = { SERVER_CONTROL: "true", CONTROL_SERVER_URL: "https://control.test", CONTROL_TOKEN: "dkc_test", DK_SERVER_ID: "srv-test-0001", DK_SERVER_NAME: "test server", DK_VERSION: "3.0.0" };
  setEnv(GOOD);

  let failed = 0;
  const pass = (ok: unknown, label: string, extra = "") => {
    if (!ok) failed++;
    console.log((ok ? "PASS  " : "FAIL  ") + label + (extra ? "  | " + extra : ""));
  };

  const queues = await import(root + "/src/queues");
  for (const q of Object.values(queues) as any[]) q?.on?.("error", () => {});
  const T = await import(from("@dbbkp/tickets"));
  const SC = await import(root + "/src/services/serverControl");
  const TK = await import(root + "/src/services/tickets");
  const CL = await import(root + "/src/services/controlLink");
  const CR = await import(root + "/src/services/controlResults");
  // The panel's link lives in the database; here in memory.
  let stored: any = null;
  CL.setControlLinkStoreForTests({ load: async () => stored, save: async (l: any) => void (stored = l) });
  // Results the control server hears, and deployments as the database would say.
  const results: { nonce: string; status: string; durationMs?: number; errorCode?: string }[] = [];
  const deploymentRows = new Map<string, { id: string; status: string; durationMs: number | null; error: string | null }>();
  CR.setControlResultsForTests({ readStates: async (ids: string[]) => ids.map((i) => deploymentRows.get(i)).filter(Boolean) as any, sender: async (nonce: string, r: any) => (results.push({ nonce, ...r }), true) });
  const express = (await import(from("express"))).default;

  // Used nonces in memory instead of Redis.
  const used = new Set<string>();
  TK.setNonceTakerForTests(async (n: string) => (used.has(n) ? false : (used.add(n), true)));

  // ── the stand-in control server ──
  let key = crypto.generateKeyPairSync("ed25519");
  let kid = "2026-11";
  const published = () => [{ kid, alg: "Ed25519", publicKey: T.rawPublicKey(key.publicKey) }];
  const calls: { path: string; body: any; auth: string | null }[] = [];
  let mode: "ok" | "blocked" | "down" | "unknown-once" | "other-device" | "same-ticket" | "unpublished-key" = "ok";
  let registered = false;
  let lastTicket = "";
  const sign = (body: any, device = body.device, k = key) => {
    const iat = Math.floor(Date.now() / 1000);
    return T.encodeTicket(T.signTicket({ v: 1, kid, account: "acc_test", device, action: body.action, app: body.app ?? "", sha256: "", nonce: T.newNonce(), iat, exp: iat + 300 }, k.privateKey));
  };
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  SC.setControlFetchForTests((async (url: any, init: any) => {
    const p = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ path: p, body, auth: init?.headers?.authorization ?? null });
    if (mode === "down") throw new Error("connect ECONNREFUSED");
    if (p === "/v1/keys") return json(200, { keys: published() });
    if (p === "/v1/devices") return (registered = true), json(200, { device: { id: body.deviceId, name: body.name } });
    if (p !== "/v1/tickets") return json(404, { error: { code: "not_found", message: "no" } });
    if (mode === "blocked") return json(403, { error: { code: "account_blocked", message: "Your account is blocked. Contact your admin." } });
    if (mode === "unknown-once" && !registered) return json(403, { error: { code: "device_unknown", message: "unknown" } });
    if (mode === "other-device") return json(200, { ticket: sign(body, "someone-else-01") });
    if (mode === "same-ticket" && lastTicket) return json(200, { ticket: lastTicket });
    if (mode === "unpublished-key") {
      // The control server rotated its key: the new one is published only now.
      key = crypto.generateKeyPairSync("ed25519");
      kid = "2026-12";
    }
    lastTicket = sign(body);
    return json(200, { ticket: lastTicket });
  }) as any);

  // ── an API with the gate in front of two routes ──
  const app = express();
  app.use(express.json());
  pass(TK.mountTickets(app) === true, "SERVER_CONTROL=true mounts the gate on a server install");
  await new Promise((r) => setTimeout(r, 20)); // the link is read in the background
  let reached = 0;
  app.post("/trpc/sites.create", (_q: any, r: any) => (reached++, r.json({ ok: true })));
  app.get("/trpc/sites.list", (_q: any, r: any) => r.json({ ok: true }));
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const create = (name = "riya-shop") =>
    fetch(`${base}/trpc/sites.create`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  const codeOf = (b: any) => b?.error?.data?.ticketCode ?? b?.error?.code;
  const tickets = () => calls.filter((c) => c.path === "/v1/tickets");
  await new Promise((r) => setTimeout(r, 50)); // the registration at start

  pass(calls.some((c) => c.path === "/v1/devices" && c.body.deviceId === "srv-test-0001" && c.body.name === "test server" && c.body.appVersion === "3.0.0"), "at start the server registers itself with its id, name and version");

  // reads never ask
  const before = calls.length;
  const read = await fetch(`${base}/trpc/sites.list`);
  pass(read.status === 200 && calls.length === before, "a read passes without asking the control server");

  // approved
  let r = await create();
  const asked = tickets().at(-1);
  pass(r.status === 200 && reached === 1, "approved: the deploy goes through", JSON.stringify(r.body));
  pass(asked?.auth === "Bearer dkc_test" && asked?.body.device === "srv-test-0001" && asked?.body.action === "deploy" && asked?.body.kind === "create-app", "it asked with the server's token, its id, and the request's class", JSON.stringify(asked?.body));
  pass(asked?.body.app === "riya-shop" && asked?.body.detail?.source === "panel", "the admin sees which app, and that it came from the panel");

  // blocked
  mode = "blocked";
  r = await create();
  pass(r.status === 403 && codeOf(r.body) === "account_blocked" && /blocked/.test(r.body.error.message) && reached === 1, "blocked: refused with the control server's own code and words", JSON.stringify(r.body));

  // down
  mode = "down";
  r = await create();
  pass(r.status === 503 && codeOf(r.body) === "control_unreachable" && reached === 1, "control server down: nothing is done (fails closed)", JSON.stringify(r.body));

  // a ticket for someone else
  mode = "other-device";
  r = await create();
  pass(r.status === 403 && codeOf(r.body) === "ticket_wrong_device" && reached === 1, "a ticket made for another device is refused");

  // the same ticket twice
  mode = "same-ticket";
  lastTicket = "";
  r = await create();
  const r2 = await create();
  pass(r.status === 200 && r2.status === 403 && codeOf(r2.body) === "ticket_used" && reached === 2, "a ticket is good once only", `${r.status} ${r2.status} ${codeOf(r2.body)}`);

  // the control server rotated its key
  mode = "unpublished-key";
  const keysAsked = calls.filter((c) => c.path === "/v1/keys").length;
  r = await create();
  pass(r.status === 200 && reached === 3 && calls.filter((c) => c.path === "/v1/keys").length === keysAsked + 1, "a new signing key is fetched once and the deploy goes through", JSON.stringify(r.body));

  // not registered yet (the control server was down at start)
  mode = "unknown-once";
  registered = false;
  r = await create();
  pass(r.status === 200 && registered && reached === 4, "a server the control server does not know registers itself and is asked again");

  // wrong settings
  mode = "ok";
  setEnv({ CONTROL_TOKEN: "not-a-token" });
  r = await create();
  pass(r.status === 503 && codeOf(r.body) === "control_not_configured" && reached === 4, "wrong settings refuse everything", JSON.stringify(r.body));
  setEnv(GOOD);

  // WebSocket: opening a terminal asks too
  mode = "blocked";
  const ws = await TK.checkWsTicket({ type: "terminal.open", appId: "x" }, { userId: null, ip: null });
  pass(ws.ok === false && (ws as any).code === "account_blocked", "opening a terminal is refused for a blocked account too", JSON.stringify(ws));
  mode = "ok";
  const ws2 = await TK.checkWsTicket({ type: "terminal.open", appId: "x" }, { userId: null, ip: null });
  pass(ws2.ok === true, "and allowed when approved", JSON.stringify(ws2));

  // ── fix: the result of each approved action is reported, once ──
  results.length = 0;
  mode = "ok";
  r = await create();
  await new Promise((res) => setTimeout(res, 30));
  const lastAsked = calls.filter((c) => c.path === "/v1/tickets").length;
  pass(r.status === 200 && results.length === 1 && results[0]!.status === "ok" && /^[0-9a-f]{32}$/.test(results[0]!.nonce) && typeof results[0]!.durationMs === "number", "an approved change reports 'ok' to the control server when it is done", JSON.stringify(results));
  app.post("/trpc/sites.redeploy", async (_q: any, rs: any) => {
    // what enqueueDeploy does inside an approved request
    const nonce = CR.noteDeployment("dep-1");
    deploymentRows.set("dep-1", { id: "dep-1", status: "building", durationMs: null, error: null });
    rs.json({ ok: true, nonce });
  });
  app.post("/trpc/sites.envSet", (_q: any, rs: any) => rs.status(400).json({ error: { message: "bad input" } }));
  results.length = 0;
  const dep = await fetch(base + "/trpc/sites.redeploy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "riya-shop" }) }).then(async (x) => ({ status: x.status, body: await x.json() }));
  await new Promise((res) => setTimeout(res, 30));
  pass(dep.status === 200 && /^[0-9a-f]{32}$/.test(dep.body.nonce ?? "") && results.length === 0 && CR.watchedCount() === 1, "a deploy that queues a build: the nonce goes with the job, and nothing is reported before the build ends", JSON.stringify(dep.body));
  await CR.checkWatched();
  pass(results.length === 0, "still building: still nothing reported");
  deploymentRows.set("dep-1", { id: "dep-1", status: "failed", durationMs: 41000, error: "Build failed: npm ERR!" });
  await CR.checkWatched();
  pass(results.length === 1 && results[0]!.status === "failed" && results[0]!.durationMs === 41000 && results[0]!.errorCode === "build_failed" && results[0]!.nonce === dep.body.nonce && CR.watchedCount() === 0, "when the build fails: reported once as failed, with its duration and a short code", JSON.stringify(results));
  await CR.checkWatched();
  pass(results.length === 1, "and never twice");
  results.length = 0;
  const bad = await fetch(base + "/trpc/sites.envSet", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  await new Promise((res) => setTimeout(res, 30));
  pass(bad.status === 400 && results.length === 1 && results[0]!.status === "failed" && results[0]!.errorCode === "http_400", "an approved request that then fails is reported as failed", JSON.stringify(results));
  void lastAsked;

  // ── fix: server wording, and no code in front of the sentence ──
  mode = "blocked";
  r = await create();
  pass(r.status === 403 && r.body.error.message === "Your account is blocked. Contact your admin." && r.body.error.data.ticketCode === "account_blocked", "a tRPC refusal's message is the sentence alone; the code stays in data.ticketCode", JSON.stringify(r.body));
  pass(SC.serverWording("token_invalid", "This access token is not valid. Ask for a new one and sign in again.").endsWith("Ask your admin for a new token, then replace it in Settings → Control server (or run the installer again with --control-token).") && /removed from the account/.test(SC.serverWording("device_revoked", "x")) && SC.serverWording("paused", "Paused.") === "Paused.", "token_invalid and device_revoked get a line about what to do on a server; other sentences stay as they are");
  mode = "ok";

  // ── the panel's link wins over the .env, and works without a restart ──
  stored = { state: "linked", url: "https://panel-link.test", token: "dkc_fromthepanel", allowInsecure: false, linkedAt: new Date().toISOString(), linkedBy: null };
  await CL.loadControlLink();
  const fromPanel = SC.controlConfig();
  pass(!("error" in fromPanel) && fromPanel.url === "https://panel-link.test" && fromPanel.token === "dkc_fromthepanel" && SC.controlSource() === "panel", "a link set in the panel is used instead of the .env", JSON.stringify(fromPanel));
  calls.length = 0;
  r = await create();
  pass(r.status === 200 && calls.some((c) => c.path === "/v1/tickets" && c.auth === "Bearer dkc_fromthepanel"), "the next deploy already asks with the panel's token");
  stored = { state: "linked", url: "http://10.0.0.5:8787", token: "dkc_fromthepanel", allowInsecure: false, linkedAt: "", linkedBy: null };
  await CL.loadControlLink();
  pass("error" in SC.controlConfig(), "an http:// link from the panel needs its own 'allow http' choice");
  stored = { ...stored, allowInsecure: true };
  await CL.loadControlLink();
  pass(!("error" in SC.controlConfig()), "and works with it");
  stored = { state: "off", unlinkedAt: new Date().toISOString(), unlinkedBy: null };
  await CL.loadControlLink();
  calls.length = 0;
  const before4 = reached;
  r = await create();
  pass(SC.serverControlOn() === false && SC.controlSource() === null && r.status === 200 && reached === before4 + 1 && calls.length === 0, "unlinked in the panel: deploys no longer ask the control server, whatever the .env says");
  stored = null;
  await CL.loadControlLink();

  // never on a desktop machine, and off by default
  setEnv({ DESKTOP_MODE: "true" });
  pass(SC.serverControlOn() === false, "a desktop machine never uses server control (it has tickets of its own)");
  setEnv({ DESKTOP_MODE: undefined, SERVER_CONTROL: undefined });
  const plain = express();
  plain.use(express.json());
  pass(SC.serverControlOn() === false && TK.mountTickets(plain) === false, "without a link the gate is there but control is off");
  let plainReached = 0;
  plain.post("/trpc/sites.create", (_q: any, rs: any) => (plainReached++, rs.json({ ok: true })));
  const plainServer = http.createServer(plain);
  await new Promise<void>((res) => plainServer.listen(0, "127.0.0.1", res));
  calls.length = 0;
  const pr = await fetch(`http://127.0.0.1:${(plainServer.address() as any).port}/trpc/sites.create`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  pass(pr.status === 200 && plainReached === 1 && calls.length === 0, "and every request passes without asking anyone");
  plainServer.close();

  // app names from the shapes the panel and MCP send
  pass(SC.appNameOf({ "0": { json: { name: "a1" } } }) === "a1" && SC.appNameOf({ params: { arguments: { name: "m1" } } }) === "m1" && SC.appNameOf(null) === "", "the app's name is found in tRPC batches and MCP calls");

  server.close();
  console.log(failed ? `\n${failed} failed` : "\nall passed");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
