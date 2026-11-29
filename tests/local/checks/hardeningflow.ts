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

  // ── The first password: "Change later", the banner, the reset command ──────
  const FIRST = "Abcdefgh12345678XYZ"; // shaped like the installer's: 16+ random letters and digits
  process.env.INITIAL_ADMIN_PASSWORD = FIRST;
  const { auditLogs } = await import("@dbbkp/db");
  const firstAdmin = await mk("firstadmin", "admin", "admin", { passwordHash: await bcrypt.hash(FIRST, 4), mustChangePassword: true });
  const F = await session(firstAdmin);
  const fp: any = await F.caller.auth.firstPassword();
  pass(fp.mustChange && fp.canChangeLater, "with the installer's first password, the forced change offers \"Change later\"");
  pass((await code(F.caller.sites.list())) === "FORBIDDEN", "until then nothing else opens");
  pass((await code(F.caller.auth.keepFirstPassword())) === "OK", "Change later lets the admin in");
  pass((await code(F.caller.sites.list())) === "OK", "and the panel works");
  pass(((await F.caller.auth.me()) as any).usingFirstPassword === true, "the banner state says: still the first password");
  await new Promise((r) => setTimeout(r, 300));
  const kept = (await db.select().from(auditLogs)).filter((a: any) => a.action === "first_password_kept" && a.actorId === firstAdmin.id);
  pass(kept.length === 1, "the skip is in the audit log");
  pass((await code(F.caller.auth.changePassword({ newPassword: "My-Own-Passw0rd-42" }))) === "BAD_REQUEST", "a later change asks for the current (first) password");
  pass((await code(F.caller.auth.changePassword({ newPassword: "My-Own-Passw0rd-42", currentPassword: FIRST }))) === "OK", "and with it, the password is changed");
  pass(((await F.caller.auth.me()) as any).usingFirstPassword === false && (await code(F.caller.sites.list())) === "OK", "the banner goes away, and this session stays signed in");

  const chose = await mk("chose", "admin", "admin", { passwordHash: await bcrypt.hash("short-but-mine", 4), mustChangePassword: true });
  const C = await session(chose);
  pass(((await C.caller.auth.firstPassword()) as any).canChangeLater === false && (await code(C.caller.auth.keepFirstPassword())) === "FORBIDDEN", "a password a person chose never offers Change later");
  const { resetAdminPassword, ResetError } = await import("@dbbkp/db");
  pass((await resetAdminPassword(db, "short", "firstadmin").then(() => "OK", (e: any) => (e instanceof ResetError ? "refused" : e.message))) === "refused" && (await bcrypt.compare("My-Own-Passw0rd-42", (await db.select().from(users).where(eq(users.id, firstAdmin.id)))[0].passwordHash)), "the reset command refuses a short password and changes nothing");
  const r = await resetAdminPassword(db, "Reset-From-Shell-77", "firstadmin");
  const after = (await db.select().from(users).where(eq(users.id, firstAdmin.id)))[0];
  pass(r.username === "firstadmin" && r.sessionsEnded >= 1 && (await bcrypt.compare("Reset-From-Shell-77", after.passwordHash)), "the reset command sets the password and signs the admin out everywhere");
  pass((await db.select().from(auditLogs)).some((a: any) => a.action === "admin_password_reset" && a.targetId === firstAdmin.id), "and writes a proper audit row (the old one failed on a missing column)");
  const F2 = await session(after);
  pass(((await F2.caller.auth.firstPassword()) as any).mustChange === true && ((await F2.caller.auth.firstPassword()) as any).canChangeLater === false && (await code(F2.caller.sites.list())) === "FORBIDDEN", "after a reset the change is forced again, with no Change later");
  // the command itself, as documented (run from the API folder, like docker exec dbbkp-api does)
  const { spawnSync } = await import("node:child_process");
  const cli = (args: string[]) => spawnSync("npx", ["tsx", path.join(root, "../../packages/db/src/reset-admin.ts"), ...args], { cwd: root, env: process.env, encoding: "utf8", timeout: 60_000 });
  const okRun = cli(["Typed-In-The-Shell-99", "firstadmin"]);
  pass(okRun.status === 0 && /is reset/.test(okRun.stdout) && !(okRun.stdout + okRun.stderr).includes("Typed-In-The-Shell-99"), "the reset command works as documented and does not print the password back", (okRun.stdout + okRun.stderr).trim().split("\n").pop());
  const badRun = cli(["short"]);
  pass(badRun.status === 1 && /Nothing was changed/.test(badRun.stderr), "and exits with 1 when it changed nothing", badRun.stderr.trim().split("\n").pop());
  pass((await resetAdminPassword(db, "Another-Long-Passw0rd", "nobody-here").then(() => "OK", (e: any) => (e instanceof ResetError ? "refused" : e.message))) === "refused", "an unknown admin name changes nothing");

  // ── Signing out ends the session on the server
  const L = await session(dev);
  const anonWith = (tok: string) => { const p: any = jwt.decode(tok); return appRouter.createCaller({ user: { sub: p.sub, sid: p.sid, username: p.username, role: p.role, mustChangePassword: false }, ip: "10.0.0.1" }); };
  pass((await code(anonWith(L.token).sites.list())) === "OK" && (await code(anonWith(L.token).auth.logout())) === "OK", "signing out answers");
  pass((await code(anonWith(L.token).sites.list())) === "UNAUTHORIZED", "and the same token no longer works anywhere");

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
