// The Cloudflare client against a stubbed fetch. Cloudflare itself is never called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CloudflareError, createCloudflare } from "../src/index";

const TOKEN = "cf_test_token_0123456789abcdef";
const Z = "0123456789abcdef0123456789abcdef";
const R = "fedcba9876543210fedcba9876543210";
type Call = { method: string; url: URL; auth: string | null; body: any };

function stub(reply: (c: Call) => { status?: number; body: any } | "timeout" | "offline") {
  const calls: Call[] = [];
  const fetchFn = (async (url: URL, init: any) => {
    const c: Call = { method: init.method, url: new URL(String(url)), auth: init.headers.authorization ?? null, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    const r = reply(c);
    if (r === "timeout") throw Object.assign(new Error("t"), { name: "TimeoutError" });
    if (r === "offline") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as any;
  return { calls, cf: createCloudflare(TOKEN, { fetch: fetchFn }) };
}
const ok = (result: any, info?: any) => ({ body: { success: true, errors: [], result, ...(info ? { result_info: info } : {}) } });
const fail = (status: number, code: number, message = "x") => ({ status, body: { success: false, errors: [{ code, message }] } });

test("zones are listed page by page, with the token in the header only", async () => {
  const { cf, calls } = stub((c) => ok(c.url.searchParams.get("page") === "1" ? [{ id: Z, name: "Example.com", status: "active" }] : [{ id: R, name: "other.org", status: "pending" }], { total_pages: 2 }));
  const zones = await cf.listZones();
  assert.deepEqual(zones.map((z) => z.name), ["example.com", "other.org"]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.auth, `Bearer ${TOKEN}`);
  assert.ok(!calls.some((c) => c.url.href.includes(TOKEN)));
});

test("a record is created with a comment, changed in place, and deleted", async () => {
  const { cf, calls } = stub((c) => (c.method === "DELETE" ? ok({ id: R }) : ok({ id: R, type: "A", name: "example.com", content: c.body.content, proxied: c.body.proxied, ttl: 1, comment: c.body.comment ?? null })));
  const made = await cf.createRecord(Z, { type: "A", name: "example.com", content: "100.27.224.143", proxied: true });
  assert.equal(made.id, R);
  assert.equal(calls[0]!.body.comment, "Created by Deploy King");
  assert.equal(calls[0]!.url.pathname, `/client/v4/zones/${Z}/dns_records`);
  await cf.updateRecord(Z, R, { type: "A", name: "example.com", content: "100.27.224.144", proxied: false });
  assert.equal(calls[1]!.method, "PATCH");
  assert.equal(calls[1]!.body.comment, undefined, "someone else's record keeps its comment");
  assert.equal(await cf.deleteRecord(Z, R), true);
});

test("only A, AAAA and CNAME records of exactly that name count", async () => {
  const { cf } = stub(() => ok([
    { id: R, type: "A", name: "example.com", content: "1.2.3.4" },
    { id: R, type: "TXT", name: "example.com", content: "v=spf1" },
    { id: R, type: "A", name: "www.example.com", content: "1.2.3.4" },
  ]));
  assert.deepEqual((await cf.recordsFor(Z, "example.com")).map((r) => r.type), ["A"]);
});

test("refusals become sentences a person can act on", async () => {
  const msg = async (reply: any, fn: (cf: any) => Promise<unknown>) => {
    const { cf } = stub(() => reply);
    try { await fn(cf); return "no error"; } catch (e) { assert.ok(e instanceof CloudflareError); assert.ok(!(e as Error).message.includes(TOKEN)); return (e as Error).message; }
  };
  assert.match(await msg(fail(403, 10000), (cf) => cf.createRecord(Z, { type: "A", name: "example.com", content: "1.2.3.4", proxied: false })), /^This token cannot edit DNS for example\.com/);
  assert.match(await msg(fail(401, 1000), (cf) => cf.listZones()), /did not accept this token/);
  assert.match(await msg(fail(400, 81053), (cf) => cf.createRecord(Z, { type: "A", name: "example.com", content: "1.2.3.4", proxied: false })), /already has a DNS record/);
  assert.match(await msg(fail(429, 971), (cf) => cf.listZones()), /limiting requests/);
  assert.match(await msg("timeout", (cf) => cf.listZones()), /did not answer in time/);
  assert.match(await msg("offline", (cf) => cf.listZones()), /Could not reach Cloudflare/);
  assert.equal(await msg(fail(404, 81044), (cf) => cf.deleteRecord(Z, R)), "no error", "a record that is gone already counts as deleted");
});

test("ids from outside never reach a URL, and a malformed token is refused before any call", async () => {
  const { cf, calls } = stub(() => ok([]));
  await assert.rejects(() => cf.recordsFor("../../zones", "example.com"));
  assert.equal(calls.length, 0);
  assert.throws(() => createCloudflare("short"), /does not look like a Cloudflare API token/);
  assert.throws(() => createCloudflare("has spaces in it 0123456789"));
});
