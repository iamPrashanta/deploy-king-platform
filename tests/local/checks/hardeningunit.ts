// Security rules that need no database: paths and links, ZIP limits, outbound address rules, the sign-in
// limiter, client addresses and headers. Each PASS line names the attack it stops.
//   cd apps/api && npx tsx ../../tests/local/checks/hardeningunit.ts
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";

async function main() {
  const root = process.cwd(); // apps/api
  const from = (m: string) => createRequire(path.join(root, "package.json")).resolve(m);
  process.env.DATABASE_URL ||= "postgres://nobody:nothing@127.0.0.1:1/none"; // nothing here talks to it
  let failed = 0;
  const pass = (ok: unknown, label: string, extra = "") => {
    if (!ok) failed++;
    console.log((ok ? "PASS  " : "FAIL  ") + label + (extra ? "  | " + extra : ""));
  };
  const throws = async (f: () => Promise<unknown>) => f().then(() => false, () => true);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dk-hard-"));

  // ── Paths and links ────────────────────────────────────────────────────────
  const B = await import(from("@dbbkp/backup"));
  const app = path.join(tmp, "app");
  fs.mkdirSync(path.join(app, "src"), { recursive: true });
  fs.writeFileSync(path.join(app, "src", "index.js"), "ok");
  fs.writeFileSync(path.join(tmp, "secret.txt"), "TOP SECRET");
  fs.symlinkSync(path.join(tmp, "secret.txt"), path.join(app, "leak"));
  fs.symlinkSync("/proc/self/environ", path.join(app, "env"));
  fs.symlinkSync(path.join(tmp, "nothing-here", "x"), path.join(app, "dangling"));
  fs.symlinkSync("src/index.js", path.join(app, "inside-link"));
  pass(await throws(() => B.realInsideRoot(app, "/leak")), "a link from an app folder to a file outside it is refused");
  pass(await throws(() => B.realInsideRoot(app, "/env")), "a link to /proc/self/environ (the platform's own secrets) is refused");
  pass(await throws(() => B.realInsideRoot(app, "/dangling")), "a dangling link is refused (writing through it would create a file wherever it points)");
  pass((await B.realInsideRoot(app, "/inside-link")) === path.join(app, "inside-link"), "a link that stays inside the folder is fine");
  pass((await B.realInsideRoot(app, "/src/new-file.txt")) === path.join(app, "src", "new-file.txt"), "a new file in a real folder is fine");
  // writing without following a link in the last part
  const victim = path.join(tmp, "victim.txt");
  fs.writeFileSync(victim, "untouched");
  fs.symlinkSync(victim, path.join(app, "plant.dk-part"));
  pass(await throws(() => B.writeFileNoFollow(path.join(app, "plant.dk-part"), "evil")), "a write never follows a link planted at the file's name", fs.readFileSync(victim, "utf8"));
  pass(fs.readFileSync(victim, "utf8") === "untouched", "and the file the link points at is not changed");
  pass(await throws(() => B.readFileNoFollow(path.join(app, "leak"), 1000)), "a read never follows a link either");
  const dropped = await B.dropEscapingLinks(app);
  pass(dropped.includes("leak") && dropped.includes("env") && dropped.includes("dangling") && dropped.includes("plant.dk-part") && !dropped.includes("inside-link"), "after a clone or an upload, links that leave the project are removed and inner ones kept", dropped.join(","));
  pass(fs.existsSync(path.join(tmp, "secret.txt")) && !fs.existsSync(path.join(app, "leak")), "removing a link never removes what it pointed at");

  // ── Project ZIPs ───────────────────────────────────────────────────────────
  const Z = await import(root + "/src/services/zipsite");
  const site = path.join(tmp, "site");
  const lim = { entries: 10, totalBytes: 1000, entryBytes: 600 };
  const f = (entryName: string, size = 10, isDirectory = false) => ({ entryName, size, isDirectory });
  pass(Z.zipProblem([f("a.txt"), f("dir/", 0, true), f("dir/b.txt")], site, lim) === null, "an ordinary archive is accepted");
  pass(!!Z.zipProblem([f("../x")], site, lim) && !!Z.zipProblem([f("/etc/cron.d/x")], site, lim) && !!Z.zipProblem([f("..\\..\\x")], site, lim), "entries that climb out of the app folder are refused (../, absolute, backslashes)");
  pass(!!Z.zipProblem(Array.from({ length: 11 }, (_, i) => f(`f${i}`)), site, lim), "too many entries are refused");
  pass(!!Z.zipProblem([f("big", 700)], site, lim), "one entry that unpacks too large is refused");
  pass(!!Z.zipProblem([f("a", 500), f("b", 500), f("c", 500)], site, lim), "a small archive that unpacks to many bytes (a zip bomb) is refused");
  const AdmZip = (await import(from("adm-zip"))).default;
  // made with Python's zipfile, which (unlike adm-zip) writes an entry name as it is given
  const zp = path.join(tmp, "bad.zip");
  require("node:child_process").execFileSync("python3", ["-I", "-c", "import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1],'w')\nz.writestr('proj/package.json','{}')\nz.writestr('../../escape.txt','x')\nz.close()", zp]);
  const err = await Z.extractProjectZip(zp, path.join(tmp, "site-bad")).then(() => null, (e: any) => e);
  pass(err instanceof Z.UnsafeArchiveError && !fs.existsSync(path.join(tmp, "escape.txt")), "a real archive with an escaping entry is refused before anything is written");
  const good = new AdmZip();
  good.addFile("proj/package.json", Buffer.from('{"name":"x"}'));
  good.addFile("proj/src/a.js", Buffer.from("1"));
  const gp = path.join(tmp, "good.zip");
  good.writeZip(gp);
  await Z.extractProjectZip(gp, path.join(tmp, "site-good"));
  pass(fs.existsSync(path.join(tmp, "site-good", "package.json")) && fs.existsSync(path.join(tmp, "site-good", "src", "a.js")), "a good archive unpacks, its single top folder unwrapped");

  // ── Client address and the known-device token ──────────────────────────────
  const CA = await import(root + "/src/services/clientAddress");
  const rq = (sock: string, xff?: string) => ({ headers: xff ? { "x-forwarded-for": xff } : {}, socket: { remoteAddress: sock } });
  pass(CA.clientAddress(rq("203.0.113.9", "1.2.3.4")) === "203.0.113.9", "a client on the internet cannot choose its address with X-Forwarded-For");
  pass(CA.clientAddress(rq("172.18.0.5", "1.2.3.4, 203.0.113.9")) === "203.0.113.9", "behind the panel or Traefik, the address the proxy added (the last one) counts, not the first");
  pass(CA.clientAddress(rq("::ffff:127.0.0.1", "not-an-ip")) === "::ffff:127.0.0.1", "a header that is not an address is ignored");
  process.env.JWT_SECRET ||= "unit-test-secret-unit-test-secret";
  const S = await import(root + "/src/services/signin");
  const dev = S.newDeviceToken("11111111-1111-1111-1111-111111111111");
  pass(S.deviceOwner(dev) === "11111111-1111-1111-1111-111111111111", "a known-device token names the account it was made for");
  pass(S.deviceOwner(dev.replace(/.$/, (c: string) => (c === "A" ? "B" : "A"))) === null && S.deviceOwner("dkd_22222222-2222-2222-2222-222222222222.x.y") === null, "a changed or made-up one is not accepted");
  pass(S.accountKey("Owner", undefined, "u1") === "account:owner" && S.accountKey("owner", dev, "11111111-1111-1111-1111-111111111111").startsWith("device:") && S.accountKey("owner", dev, "someone-else") === "account:owner", "wrong passwords count per account, except from a browser that signed in to THAT account before");
  const RL = await import(root + "/src/services/ratelimit");
  RL.resetLimitsForTests();
  const t0 = Date.now();
  for (let i = 0; i < 10; i++) RL.noteFailure("account", "account:owner", t0);
  const blocked = (key: string, at: number) => { try { RL.checkLimit("account", key, at); return false; } catch { return true; } };
  pass(blocked("account:owner", t0 + 1000) && !blocked("device:abc", t0 + 1000), "10 wrong passwords stop that account, and a known browser still gets in");
  pass(!blocked("account:owner", t0 + 16 * 60_000), "and the limit ends after 15 minutes: nobody is locked out for good");
  RL.resetLimitsForTests();

  // ── Outbound requests: Git repositories and workflow steps ─────────────────
  const N = await import(from("@dbbkp/security"));
  pass(N.addressKind("169.254.169.254") === "metadata" && N.addressKind("fd00:ec2::254") === "metadata" && N.addressKind("::ffff:169.254.169.254") === "metadata", "the cloud metadata address is recognised in every spelling");
  pass(["127.0.0.1", "10.1.2.3", "172.18.0.4", "192.168.1.1", "::1", "::ffff:7f00:1", "0.0.0.0"].every((a) => N.addressKind(a) === "private") && N.addressKind("140.82.112.3") === "public", "loopback and private ranges are private, the rest public");
  const V = await import(root + "/src/services/validation");
  pass(V.repoHost("https://github.com/a/b.git") === "github.com" && V.repoHost("git@gitlab.com:a/b.git") === "gitlab.com" && V.repoHost("ssh://git@[::1]:22/x") === "::1", "the host of every kind of git URL is found");
  pass(!!(await V.repoUrlProblem("https://169.254.169.254/latest/meta-data", { isAdmin: true })), "nobody, not even an admin, clones from the cloud metadata address");
  pass(!!(await V.repoUrlProblem("https://127.0.0.1:4000/x.git", { isAdmin: false })) && (await V.repoUrlProblem("https://127.0.0.1:4000/x.git", { isAdmin: true })) === null, "a member cannot point a clone at the platform's own services; an admin can (own Git server)");
  pass(!!(await V.repoUrlProblem("https://localhost/x.git", { isAdmin: false })), "a name that resolves to a private address counts as private");
  pass(!!(await V.repoUrlProblem("file:///etc/passwd", { isAdmin: true })) && !!(await V.repoUrlProblem("ext::sh -c id", { isAdmin: true })), "file:// and ext:: URLs are refused");
  pass(V.GIT_SAFE_ENV.GIT_ALLOW_PROTOCOL === "https:ssh" && V.GIT_SAFE_ARGS.includes("http.followRedirects=false"), "git runs with https and ssh only, and follows no redirect");
  const http = await import("node:http");
  const srv = http.createServer((_q, r) => r.end("internal")).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const port = (srv.address() as any).port;
  const blockedFetch = await N.guardedFetch(`http://localhost:${port}/`, {}, { allowPrivate: false }).then(() => "reached", (e: any) => e.message);
  pass(/private or internal/.test(blockedFetch), "a workflow of a member cannot reach a service on this machine, even through a name", blockedFetch);
  const okFetch = await N.guardedFetch(`http://127.0.0.1:${port}/`, {}, { allowPrivate: true }).then((r: Response) => r.text(), (e: any) => e.message);
  pass(okFetch === "internal", "an admin's workflow can", okFetch);
  const meta = await N.guardedFetch("http://169.254.169.254/latest/meta-data/", {}, { allowPrivate: true }).then(() => "reached", (e: any) => e.message);
  pass(/metadata/.test(meta), "nobody's workflow reaches the cloud metadata address", meta);
  srv.close();

  // ── Server control over plain http ─────────────────────────────────────────
  const SC = await import(root + "/src/services/serverControl");
  const env = (url: string, more: Record<string, string> = {}) => ({ CONTROL_SERVER_URL: url, CONTROL_TOKEN: "dkc_" + "a".repeat(40), DK_SERVER_ID: "srv-abcdefgh", ...more }) as any;
  pass("error" in SC.controlConfig(env("http://203.0.113.5:8787")), "an http:// control server on another machine is refused: the server's token would cross the network in clear");
  pass(!("error" in SC.controlConfig(env("http://203.0.113.5:8787", { CONTROL_ALLOW_INSECURE: "true" }))), "unless CONTROL_ALLOW_INSECURE=true says so (a test between two servers)");
  pass(!("error" in SC.controlConfig(env("https://control.example.com"))) && !("error" in SC.controlConfig(env("http://127.0.0.1:8787"))), "https://, and http:// on this machine, need nothing");

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? `${failed} FAILED` : "hardening holds");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => {
  console.error("CRASH", e);
  process.exit(1);
});
