// Settings → Control server (apps/api/src/services/controlPanel.ts): link with a token, a free trial by
// email code, each state the card shows, replace the token, unlink. A stand-in control server; the link
// is kept in memory instead of the database. No database, Redis or network is used.
//   cd apps/api && npx tsx ../../tests/local/checks/controlpanelunit.ts
import path from "node:path";

async function main() {
  const root = process.cwd(); // apps/api
  process.env.DATABASE_URL ||= "postgres://nobody:nothing@127.0.0.1:1/none";
  for (const k of ["DESKTOP_MODE", "SERVER_CONTROL", "CONTROL_SERVER_URL", "CONTROL_TOKEN", "CONTROL_ALLOW_INSECURE", "DK_SERVER_ID"]) delete process.env[k];
  process.env.DK_SERVER_NAME = "shop-server";
  process.env.DK_VERSION = "3.0.0";

  let failed = 0;
  const pass = (ok: unknown, label: string, extra = "") => {
    if (!ok) failed++;
    console.log((ok ? "PASS  " : "FAIL  ") + label + (extra ? "  | " + extra : ""));
  };
  const throws = async (fn: () => Promise<unknown>): Promise<{ code: string; message: string } | null> => {
    try {
      await fn();
      return null;
    } catch (e: any) {
      return { code: e.code, message: e.message };
    }
  };

  const SC = await import(path.join(root, "src/services/serverControl"));
  const CL = await import(path.join(root, "src/services/controlLink"));
  const CP = await import(path.join(root, "src/services/controlPanel"));
  let stored: any = null;
  CL.setControlLinkStoreForTests({ load: async () => stored, save: async (l: any) => void (stored = l) });
  await CL.loadControlLink();

  const GOOD = "dkc_" + "A1b2C3d4E5".repeat(4);
  const REVOKED = "dkc_" + "R1b2C3d4E5".repeat(4);
  const BLOCKED = "dkc_" + "B1b2C3d4E5".repeat(4);
  const TRIAL = "dkc_" + "T1b2C3d4E5".repeat(4);
  let down = false;
  const revoked = new Set<string>([REVOKED]);
  const devices: { token: string; body: any }[] = [];
  const asked: { path: string; auth: string | null; body: any }[] = [];
  let trialCode = "";
  const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  SC.setControlFetchForTests((async (url: any, init: any) => {
    const u = new URL(String(url));
    const auth = (init?.headers?.authorization as string | undefined) ?? null;
    const token = auth?.replace(/^Bearer /, "") ?? "";
    const body = init?.body ? JSON.parse(init.body) : null;
    asked.push({ path: u.pathname, auth, body });
    if (down) throw new Error("ECONNREFUSED");
    if (u.pathname === "/v1/signup/start") {
      if (body.kind !== "server") return json(400, { error: { code: "bad_request", message: "kind" } });
      trialCode = "246810";
      return json(200, { delivery: "email", expiresAt: "x", message: `We sent a 6-digit code to ${body.email}. It works for 10 minutes.` });
    }
    if (u.pathname === "/v1/signup/verify") {
      if (body.code !== trialCode) return json(400, { error: { code: "code_wrong", message: "That code is not right. 4 tries are left." } });
      return json(200, { token: TRIAL, account: { id: "acc_t", email: body.email }, created: true, trial: { endsAt: "2026-12-06T00:00:00Z", daysLeft: 7 } });
    }
    if (revoked.has(token)) return json(401, { error: { code: "token_invalid", message: "This access token is not valid. Ask for a new one and sign in again." } });
    if (![GOOD, BLOCKED, TRIAL].includes(token)) return json(401, { error: { code: "token_invalid", message: "This access token is not valid. Ask for a new one and sign in again." } });
    if (u.pathname === "/v1/me") {
      const blocked = token === BLOCKED;
      return json(200, { account: { id: "acc", email: token === TRIAL ? "neha@example.com" : blocked ? "bad@example.com" : "asha@example.com", name: "x", status: blocked ? "blocked" : "active" }, plan: { id: token === TRIAL ? "trial" : "pro", name: token === TRIAL ? "Trial" : "Pro" }, trial: token === TRIAL ? { status: "active", daysLeft: 7, endsAt: "2026-12-06T00:00:00Z" } : null });
    }
    if (u.pathname === "/v1/devices") {
      devices.push({ token, body });
      return json(200, { device: { id: body.deviceId, name: body.name } });
    }
    return json(404, { error: { code: "not_found", message: "no" } });
  }) as any);

  const U = "https://control.example.com";
  let s = await CP.controlStatus();
  pass(s.state === "not_linked" && s.source === null && s.account === null, "not linked: the card says so", JSON.stringify(s));

  let e = await throws(() => CP.linkControl({ url: U, token: "my-panel-password", allowInsecure: false }, "u1"));
  pass(e?.code === "token_format" && /It starts with dkc_/.test(e.message) && asked.length === 0 && stored === null, "a password pasted as the token: refused before anything is sent or kept", JSON.stringify(e));
  e = await throws(() => CP.linkControl({ url: U, token: REVOKED, allowInsecure: false }, "u1"));
  pass(e?.code === "token_invalid" && /does not accept this token/.test(e.message) && stored === null, "a token the control server does not accept: said plainly, nothing kept", JSON.stringify(e));
  e = await throws(() => CP.linkControl({ url: U, token: BLOCKED, allowInsecure: false }, "u1"));
  pass(e?.code === "account_blocked" && /bad@example.com is blocked/.test(e.message) && stored === null, "a blocked account: said plainly, nothing kept", JSON.stringify(e));
  down = true;
  e = await throws(() => CP.linkControl({ url: U, token: GOOD, allowInsecure: false }, "u1"));
  pass(e?.code === "control_unreachable" && /could not be reached/.test(e.message) && stored === null, "the control server cannot be reached: said plainly, nothing kept", JSON.stringify(e));
  down = false;
  e = await throws(() => CP.linkControl({ url: "http://10.0.0.5:8787", token: GOOD, allowInsecure: false }, "u1"));
  pass(e?.code === "url_insecure" && /allow http/.test(e.message), "an http:// address needs the 'I understand, allow http' box", JSON.stringify(e));
  e = await throws(() => CP.linkControl({ url: "not a url", token: GOOD, allowInsecure: false }, "u1"));
  pass(e?.code === "url_invalid", "something that is not an address is refused");

  s = await CP.linkControl({ url: U + "/", token: GOOD, allowInsecure: false }, "u1");
  pass(s.state === "linked" && s.source === "panel" && s.url === U && s.account?.email === "asha@example.com" && s.account?.plan === "Pro", "Link: the token is tested, then the server is linked; the card shows the account and plan", JSON.stringify(s));
  pass(stored?.state === "linked" && stored.token === GOOD && SC.serverControlOn() === true, "the link is kept, and control is on from the next request (no restart)");
  const reg = devices[devices.length - 1];
  pass(reg?.token === GOOD && reg.body.name === "shop-server" && /^srv-[0-9a-f]{20}$/.test(reg.body.deviceId) && reg.body.deviceId === stored.serverId, "the server is registered right away, with an id the link keeps", JSON.stringify(reg?.body));

  revoked.add(GOOD);
  s = await CP.controlStatus();
  pass(s.state === "problem" && s.problem?.code === "token_invalid" && /replace it in Settings → Control server/.test(s.problem.message), "the token was revoked: the card shows the problem, with what to do on a server", JSON.stringify(s.problem));
  revoked.delete(GOOD);
  down = true;
  s = await CP.controlStatus();
  pass(s.state === "problem" && s.problem?.code === "control_unreachable", "the control server cannot be reached: a problem, in plain words", JSON.stringify(s.problem));
  down = false;

  // Replace the token: the same server id stays.
  const firstId = stored.serverId;
  s = await CP.linkControl({ url: U, token: GOOD, allowInsecure: false }, "u1");
  pass(s.state === "linked" && stored.serverId === firstId, "Replace token: linked again, as the same server");

  s = await CP.unlinkControl("u1");
  pass(s.state === "not_linked" && stored?.state === "off" && SC.serverControlOn() === false, "Unlink: deploys no longer ask the control server", JSON.stringify(s));
  process.env.SERVER_CONTROL = "true";
  process.env.CONTROL_SERVER_URL = U;
  process.env.CONTROL_TOKEN = GOOD;
  process.env.DK_SERVER_ID = "srv-from-installer-01";
  pass(SC.serverControlOn() === false, "unlinked in the panel stays unlinked even when the installer's .env says otherwise");
  stored = null;
  await CL.loadControlLink();
  s = await CP.controlStatus();
  pass(s.state === "linked" && s.source === "installer", "with nothing set in the panel, the installer's link shows as such", JSON.stringify(s));
  for (const k of ["SERVER_CONTROL", "CONTROL_SERVER_URL", "CONTROL_TOKEN", "DK_SERVER_ID"]) delete process.env[k];

  // Free trial from the card.
  asked.length = 0;
  const started = await CP.startControlTrial({ url: U, email: "neha@example.com", allowInsecure: false });
  const startBody = asked.find((a) => a.path === "/v1/signup/start")!;
  pass(started.delivery === "email" && /We sent a 6-digit code/.test(started.message) && startBody.auth === null && startBody.body.kind === "server", "Start free trial: a code is asked for, as a server, without any token", JSON.stringify(startBody.body));
  e = await throws(() => CP.verifyControlTrial({ url: U, email: "neha@example.com", code: "111111", allowInsecure: false }, "u1"));
  pass(e?.code === "code_wrong" && /4 tries are left/.test(e.message), "a wrong code: the control server's sentence");
  s = await CP.verifyControlTrial({ url: U, email: "neha@example.com", code: "246 810", allowInsecure: false }, "u1");
  const verifyBody = asked.find((a) => a.path === "/v1/signup/verify" && a.body.code === "246810")!;
  pass(s.state === "linked" && s.account?.plan === "Trial" && s.account.trial?.daysLeft === 7 && stored.token === TRIAL, "the right code links the server on its trial; the card shows the days left", JSON.stringify(s.account));
  pass(verifyBody.body.deviceId === startBody.body.deviceId && stored.serverId === startBody.body.deviceId, "the server id the code was made for is the one the link keeps");
  e = await throws(() => CP.startControlTrial({ url: U, email: "nope", allowInsecure: false }));
  pass(e?.code === "email_format", "Start free trial needs an email address");

  console.log(failed ? `\n${failed} FAILED` : "\nall passed");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
