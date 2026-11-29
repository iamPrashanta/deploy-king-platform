// The hardening fixes against a real database, through the API's own router, its REST routes and its
// WebSocket gateway on a local port. No containers, no Redis (queues are never reached here).
//   PG=postgres://postgres:postgres@127.0.0.1:5432 bash tests/local/checks/datalocal.sh hardeningflow.ts
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";
import jwt from "jsonwebtoken";

async function main() {
  const root = process.cwd();
  process.env.SITES_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "dk-hardflow-"));
  const queues = await import(root + "/src/queues");
  for (const q of Object.values(queues) as any[]) q?.on?.("error", () => {});
  const { appRouter } = await import(root + "/src/trpc/index");
  const { db, users, sites, siteAccess, sessions } = await import("@dbbkp/db");
  const { issueSession } = await import(root + "/src/services/team");
  const { eq } = await import("drizzle-orm");
  const bcrypt = (await import("bcryptjs")).default;
  const express = (await import("express")).default;
  const { WebSocket } = await import("ws");
  let failed = 0;
  const pass = (ok: unknown, label: string, extra = "") => {
    if (!ok) failed++;
    console.log((ok ? "PASS  " : "FAIL  ") + label + (extra ? "  | " + extra : ""));
  };
  const code = async (p: Promise<unknown>) => p.then(() => "OK", (e: any) => e?.code ?? String(e?.message).slice(0, 80));
  const PW = "Hardening-Passw0rd-1";
  const mk = async (username: string, role: string, teamRole: string | null, more: any = {}) =>
    (await db.insert(users).values({ email: username + "@t.local", username, passwordHash: await bcrypt.hash(PW, 4), role, teamRole, ...more }).returning())[0];
  const session = async (u: any) => {
    const s = await issueSession(u);
    const p: any = jwt.decode(s.token);
    return { token: s.token, caller: appRouter.createCaller({ user: { sub: u.id, sid: p.sid, username: u.username, role: u.role, mustChangePassword: false }, ip: "10.0.0.1" }) };
  };
  const owner = await mk("owner", "admin", "admin");
  const dev = await mk("dev", "user", "developer");
  const view = await mk("view", "user", "viewer");

  // An app whose cloned source holds a link to a file of this server
  const [app] = await db.insert(sites).values({ userId: owner.id, domain: "evil.test", type: "node", docRoot: "", source: "git", repoUrl: "https://example.com/x.git", status: "active" }).returning();
  const docRoot = path.join(process.env.SITES_ROOT!, app.id);
  await db.update(sites).set({ docRoot }).where(eq(sites.id, app.id));
  fs.mkdirSync(docRoot, { recursive: true });
  const secretFile = path.join(os.tmpdir(), `dk-hardflow-secret-${process.pid}`);
  fs.writeFileSync(secretFile, "MASTER_KEY=not-for-you");
  fs.symlinkSync(secretFile, path.join(docRoot, "leak.txt"));
  fs.writeFileSync(path.join(docRoot, "index.js"), "ok");
  await db.insert(siteAccess).values({ siteId: app.id, userId: dev.id });
  const D = await session(dev), V = await session(view), O = await session(owner);

  // ── Files: links out of the app folder
  pass((await D.caller.files.readFile({ siteId: app.id, filePath: "/index.js" })) === "ok", "a developer reads a file of an app shared with them");
  const leak = await D.caller.files.readFile({ siteId: app.id, filePath: "/leak.txt" }).then((c: any) => String(c), (e: any) => e.code);
  pass(leak !== "MASTER_KEY=not-for-you" && leak === "BAD_REQUEST", "but not through a link the repository planted to a file of the server", leak);
  const w = await code(D.caller.files.writeFile({ siteId: app.id, filePath: "/leak.txt", content: "overwritten" }));
  pass(w !== "OK" && fs.readFileSync(secretFile, "utf8") === "MASTER_KEY=not-for-you", "nor write through it", w);

  // ── Who may reach out to a URL or make workflows
  pass((await code(V.caller.git.inspect({ repoUrl: "https://github.com/a/b", branch: "main" }))) === "FORBIDDEN", "a viewer cannot make the server clone a repository");
  pass((await code(D.caller.git.inspect({ repoUrl: "https://169.254.169.254/latest/x.git", branch: "main" }))) === "BAD_REQUEST", "a developer cannot point the project check at the cloud metadata address");
  pass((await code(D.caller.git.branches({ repoUrl: "https://127.0.0.1:4000/x.git" }))) === "BAD_REQUEST", "nor at the platform's own services");
  pass((await code(V.caller.automations.create({ name: "x" }))) === "FORBIDDEN", "a viewer cannot make a workflow");

  // ── Password change
  pass((await code(D.caller.auth.changePassword({ newPassword: "Another-Passw0rd-9" }))) === "BAD_REQUEST", "changing the password asks for the current one");
  pass((await code(D.caller.auth.changePassword({ newPassword: "short", currentPassword: PW }))) === "BAD_REQUEST", "and at least 12 characters");
  pass((await code(D.caller.auth.changePassword({ newPassword: "Another-Passw0rd-9", currentPassword: PW }))) === "OK", "with both, it works");

  // ── The API's own HTTP surface: REST, headers, the WebSocket
  const { corsOptions, securityHeaders, safeErrorHandler } = await import(root + "/src/services/httpSecurity");
  const cors = (await import("cors")).default;
  const authRouter = (await import(root + "/src/routes/auth")).default;
  const { setupWebSocketGateway } = await import(root + "/src/ws/gateway");
  const appx = express();
  appx.use(securityHeaders);
  appx.use(cors(corsOptions()));
  appx.use(express.json());
  appx.use("/api/auth", authRouter);
  appx.get("/boom", () => { throw new Error("/secret/path/db.sql failed"); });
  appx.use(safeErrorHandler);
  const server = http.createServer(appx);
  setupWebSocketGateway(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const me = await fetch(`${base}/api/auth/me`, { headers: { authorization: `Bearer ${O.token}`, origin: "https://evil.example" } });
  pass(me.status === 200 && me.headers.get("x-content-type-options") === "nosniff" && me.headers.get("x-frame-options") === "DENY", "the API answers with nosniff and no framing");
  pass(!me.headers.get("access-control-allow-origin"), "and does not tell another site it may read the answer (no open CORS)", String(me.headers.get("access-control-allow-origin")));
  const boom = await fetch(`${base}/boom`);
  const boomText = await boom.text();
  pass(boom.status === 500 && !boomText.includes("/secret/path"), "an error answer says nothing about files or queries", boomText.slice(0, 80));
  await db.update(users).set({ suspendedAt: new Date() }).where(eq(users.id, view.id));
  pass((await fetch(`${base}/api/auth/me`, { headers: { authorization: `Bearer ${V.token}` } })).status === 401, "a suspended member's session no longer works on the REST routes");
  const wsTry = (token: string, msg?: any) => new Promise<{ closed: number | null; got: any[] }>((resolve) => {
    const got: any[] = [];
    const s = new WebSocket(`${base.replace("http", "ws")}/ws?token=${encodeURIComponent(token)}`);
    s.on("message", (m: any) => {
      const j = JSON.parse(String(m));
      got.push(j);
      if (j.type === "connected" && msg) s.send(JSON.stringify(msg));
    });
    s.on("close", (c: number) => resolve({ closed: c, got }));
    setTimeout(() => { s.close(); resolve({ closed: null, got }); }, 1500);
  });
  pass((await wsTry(V.token)).closed === 4001, "nor on the WebSocket");
  const D2 = await session(dev); // the password change above ended the earlier sessions
  const logs = await wsTry(D2.token, { type: "subscribe", channel: "logs", id: "any-job" });
  pass(logs.got.some((g) => /Permission denied/.test(g.error ?? "")) && !logs.got.some((g) => g.type === "subscribed"), "a member cannot listen to pipeline build output by guessing a job id");
  await db.update(users).set({ mustChangePassword: true }).where(eq(users.id, owner.id));
  pass((await wsTry(O.token)).closed === 4001, "a session that still owes the first password change cannot open the WebSocket");
  pass((await fetch(`${base}/api/auth/me`, { headers: { authorization: `Bearer ${D2.token}` } })).status === 200, "a fresh session works on the REST routes");
  await db.update(sessions).set({ lastActivityAt: new Date(Date.now() - 31 * 60_000) }).where(eq(sessions.userId, dev.id));
  pass((await fetch(`${base}/api/auth/me`, { headers: { authorization: `Bearer ${D2.token}` } })).status === 401, "a session idle for 30 minutes is over on the REST routes too");

  server.close();
  fs.rmSync(process.env.SITES_ROOT!, { recursive: true, force: true });
  fs.rmSync(secretFile, { force: true });
  console.log(failed ? `${failed} FAILED` : "hardening flow holds");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => {
  console.error("CRASH", e);
  process.exit(1);
});
