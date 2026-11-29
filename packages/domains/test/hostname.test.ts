// Hostname checks and the www pair.   pnpm --filter @dbbkp/domains test
import { test } from "node:test";
import assert from "node:assert/strict";
import { displayHostname, isApex, parseHostname, registrableDomain, relativeName, wwwPartner } from "../src/index";

const ok = (input: string) => {
  const r = parseHostname(input);
  assert.ok(r.ok, `${input}: ${!r.ok ? r.problem : ""}`);
  return r.hostname;
};
const problem = (input: unknown) => {
  const r = parseHostname(input);
  assert.ok(!r.ok, `${String(input)} should be refused`);
  return r.problem;
};

test("what people paste is reduced to the name, in lower case", () => {
  assert.equal(ok("Example.COM"), "example.com");
  assert.equal(ok("  https://www.Example.com/pricing?x=1 "), "www.example.com");
  assert.equal(ok("example.com."), "example.com");
  assert.equal(ok("http://shop.example.co.uk:8080"), "shop.example.co.uk");
});

test("international names are stored as punycode and shown as typed", () => {
  const h = ok("München.de");
  assert.equal(h, "xn--mnchen-3ya.de");
  assert.equal(displayHostname(h), "münchen.de");
});

test("wildcards, addresses and broken names are refused with a reason", () => {
  assert.match(problem("*.example.com"), /Wildcard domains .* not supported yet/);
  assert.match(problem("192.168.1.10"), /not an IP address/);
  assert.match(problem("[2001:db8::1]"), /not an IP address/);
  assert.match(problem("localhost"), /dot/);
  assert.match(problem("app.localhost"), /cannot be reached from the internet/);
  assert.match(problem("site.test"), /cannot be reached/);
  assert.match(problem("exa mple.com"), /one domain name at a time/);
  assert.match(problem("a.com, b.com"), /one domain name at a time/);
  assert.match(problem("-bad.example.com"), /not a valid domain name/);
  assert.match(problem("bad_.example.com"), /not a valid domain name/);
  assert.match(problem("example.com`) || Host(`evil.com"), /not a valid|one domain/);
  assert.match(problem("ex$ample.com"), /not a valid domain name/);
  assert.match(problem("example.123"), /not a valid domain name/);
  assert.match(problem(""), /Type a domain/);
  assert.match(problem(42), /Type a domain/);
  assert.match(problem("a".repeat(64) + ".com"), /63 characters/);
  assert.match(problem(("a".repeat(60) + ".").repeat(5) + "com"), /253 characters/);
});

test("the registered domain, and whether a name is one", () => {
  assert.equal(registrableDomain("app.eu.example.com"), "example.com");
  assert.equal(registrableDomain("shop.example.co.uk"), "example.co.uk");
  assert.equal(registrableDomain("a.b.example.com", ["b.example.com"]), "b.example.com", "a known Cloudflare zone wins");
  assert.ok(isApex("example.com"));
  assert.ok(isApex("example.co.uk"));
  assert.ok(!isApex("app.example.com"));
  assert.ok(!isApex("co.uk"));
  assert.equal(relativeName("example.com", "example.com"), "@");
  assert.equal(relativeName("www.example.com", "example.com"), "www");
  assert.equal(relativeName("app.eu.example.com", "example.com"), "app.eu");
});

test("www pairing goes both ways, and only for a domain itself", () => {
  assert.equal(wwwPartner("example.com"), "www.example.com");
  assert.equal(wwwPartner("www.example.com"), "example.com");
  assert.equal(wwwPartner("example.co.uk"), "www.example.co.uk");
  assert.equal(wwwPartner("www.example.co.uk"), "example.co.uk");
  assert.equal(wwwPartner("app.example.com"), null);
  assert.equal(wwwPartner("www.co.uk"), null);
  assert.equal(wwwPartner("blog.example.com", ["blog.example.com"]), "www.blog.example.com", "a zone of its own counts as a domain");
});
