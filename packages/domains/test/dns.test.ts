// The DNS verdicts and the records to set, on fixed answers. No resolver is asked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalIp, createPublicResolver, dnsVerdict, isCloudflareIp, recordsFor, type Lookup } from "../src/index";

const server = { ipv4: ["100.27.224.143"], ipv6: ["2600:1f18:abcd::10"] };
const L = (a: string[] = [], aaaa: string[] = [], extra: Partial<Lookup> = {}): Lookup => ({ a, aaaa, cname: null, error: null, ...extra });

test("pointing here is ok, nothing is missing, elsewhere is wrong", () => {
  assert.equal(dnsVerdict("example.com", L(["100.27.224.143"]), server).state, "ok");
  assert.equal(dnsVerdict("example.com", L(["100.27.224.143"], ["2600:1f18:abcd:0::10"]), server).state, "ok", "IPv6 spelled differently is the same address");
  const missing = dnsVerdict("example.com", L(), server);
  assert.equal(missing.state, "missing");
  assert.equal(missing.message, "example.com has no DNS record yet.");
  const wrong = dnsVerdict("example.com", L(["203.0.113.9"]), server);
  assert.equal(wrong.state, "wrong");
  assert.match(wrong.message, /points to 203\.0\.113\.9\. It must point to 100\.27\.224\.143/);
});

test("half right is still wrong, and says what to remove", () => {
  const two = dnsVerdict("example.com", L(["100.27.224.143", "203.0.113.9"]), server);
  assert.equal(two.state, "wrong");
  assert.match(two.message, /Remove 203\.0\.113\.9/);
  const v6 = dnsVerdict("example.com", L(["100.27.224.143"], ["2001:db8::99"]), server);
  assert.equal(v6.state, "wrong");
  assert.match(v6.message, /AAAA/);
  assert.match(dnsVerdict("example.com", L(["192.168.1.5"]), server).message, /private network/);
});

test("Cloudflare's proxy is fine, Cloudflare and another address together is not", () => {
  const p = dnsVerdict("example.com", L(["104.21.32.1", "172.67.1.2"], ["2606:4700:3030::6815:2001"]), server);
  assert.equal(p.state, "proxied");
  assert.equal(dnsVerdict("example.com", L(["104.21.32.1", "203.0.113.9"]), server).state, "wrong");
  assert.ok(isCloudflareIp("104.16.0.1") && isCloudflareIp("2606:4700::1") && !isCloudflareIp("100.27.224.143"));
});

test("a failed look-up decides nothing", () => {
  assert.equal(dnsVerdict("example.com", L([], [], { error: "no answer in time" }), server).state, "error");
  assert.equal(dnsVerdict("example.com", L(["203.0.113.9"]), { ipv4: [], ipv6: [] }).state, "error", "without this server's address nothing can be compared");
});

test("the records to set, in plain words", () => {
  const apex = recordsFor("example.com", { zone: "example.com", server: { ipv4: ["100.27.224.143"], ipv6: [] } });
  assert.deepEqual(apex.map((r) => r.text), ["A record, name @, value 100.27.224.143"]);
  const www = recordsFor("www.example.com", { zone: "example.com", server, cnameTo: "example.com" });
  assert.deepEqual(www.map((r) => r.text), ["CNAME record, name www, value example.com"]);
  const sub = recordsFor("app.example.com", { zone: "example.com", server });
  assert.deepEqual(sub.map((r) => [r.type, r.name, r.value, !!r.optional]), [["A", "app", "100.27.224.143", false], ["AAAA", "app", "2600:1f18:abcd::10", true]]);
  assert.equal(canonicalIp("2001:DB8:0:0:0:0:0:1"), "2001:db8:0:0:0:0:0:1");
  assert.equal(canonicalIp("2001:db8::1"), canonicalIp("2001:db8:0::1"));
});

test("the resolver never throws, and refuses what is not a hostname", async () => {
  // A resolver at an address nothing answers on, and DNS over HTTPS that fails: an error, not an exception.
  const resolve = createPublicResolver({ servers: ["127.0.0.1:9"], timeoutMs: 600, fetch: (async () => { throw new Error("offline"); }) as any });
  const r = await resolve("example.com");
  assert.ok(r.error && !r.a.length);
  await assert.rejects(() => resolve("bad host`"));
});

test("DNS over HTTPS answers are read when plain DNS cannot leave the server", async () => {
  const fetchStub = (async (url: URL) => {
    const type = url.searchParams.get("type");
    const Answer = type === "A" ? [{ type: 5, data: "example.com." }, { type: 1, data: "100.27.224.143" }] : [];
    return new Response(JSON.stringify({ Status: 0, Answer }), { status: 200 });
  }) as any;
  const resolve = createPublicResolver({ servers: ["127.0.0.1:9"], timeoutMs: 600, fetch: fetchStub });
  const r = await resolve("www.example.com");
  assert.deepEqual(r, { a: ["100.27.224.143"], aaaa: [], cname: "example.com", error: null });
});
