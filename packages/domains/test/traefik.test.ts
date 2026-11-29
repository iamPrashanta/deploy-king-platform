// The proxy configuration written for custom domains.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDynamicConfig, routerName, toYaml, type RouteSite } from "../src/index";

const SITE = "11111111-2222-4333-8444-555555555555";
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const opts = { tls: true, certResolver: "letsencrypt", entryWeb: "web", entryWebSecure: "websecure", publicHttpPort: 80 };
const site = (domains: RouteSite["domains"]): RouteSite[] => [{ id: SITE, domains }];

test("each hostname gets an HTTPS router with a certificate and an HTTP router that redirects", () => {
  const c = buildDynamicConfig(site([{ id: A, hostname: "example.com", role: "primary", proxied: false }]), opts);
  const r = routerName(A);
  assert.deepEqual(c.http.routers[r], { rule: "Host(`example.com`)", entryPoints: ["websecure"], service: "site-11111111@docker", tls: { certResolver: "letsencrypt" } });
  assert.deepEqual(c.http.routers[`${r}-http`], { rule: "Host(`example.com`)", entryPoints: ["web"], service: "site-11111111@docker", middlewares: ["dk-domains-https"] });
});

test("a redirect name answers with a permanent redirect that keeps path and query, and has its own certificate", () => {
  const c = buildDynamicConfig(site([
    { id: A, hostname: "example.com", role: "primary", proxied: false },
    { id: B, hostname: "www.example.com", role: "redirect", proxied: false },
  ]), opts);
  const r = routerName(B);
  assert.deepEqual(c.http.routers[r], { rule: "Host(`www.example.com`)", entryPoints: ["websecure"], service: "noop@internal", middlewares: [`${r}-to`], tls: { certResolver: "letsencrypt" } });
  assert.deepEqual(c.http.routers[`${r}-http`]!.middlewares, [`${r}-to`], "plain HTTP goes straight to the primary, one hop");
  const m: any = c.http.middlewares[`${r}-to`];
  assert.equal(m.redirectRegex.permanent, true);
  const target = "https://www.example.com/pricing?plan=pro".replace(new RegExp(m.redirectRegex.regex), m.redirectRegex.replacement.replace("${1}", "$1"));
  assert.equal(target, "https://example.com/pricing?plan=pro");
});

test("a redirect without a routed primary serves the app instead of pointing nowhere", () => {
  const c = buildDynamicConfig(site([{ id: B, hostname: "www.example.com", role: "redirect", proxied: false }]), opts);
  assert.equal(c.http.routers[routerName(B)]!.service, "site-11111111@docker");
});

test("behind Cloudflare's proxy no certificate is requested and plain HTTP is not bounced", () => {
  const c = buildDynamicConfig(site([{ id: A, hostname: "example.com", role: "primary", proxied: true }]), opts);
  assert.deepEqual(c.http.routers[routerName(A)]!.tls, {});
  assert.equal(c.http.routers[`${routerName(A)}-http`]!.middlewares, undefined);
});

test("without TLS there is one plain router, and redirects keep the public port", () => {
  const c = buildDynamicConfig(site([
    { id: A, hostname: "example.com", role: "primary", proxied: false },
    { id: B, hostname: "www.example.com", role: "redirect", proxied: false },
  ]), { ...opts, tls: false, publicHttpPort: 8088 });
  assert.deepEqual(Object.keys(c.http.routers).sort(), [routerName(A), routerName(B)].sort());
  assert.equal((c.http.middlewares[`${routerName(B)}-to`] as any).redirectRegex.replacement, "http://example.com:8088${1}");
  assert.equal(c.http.routers[routerName(A)]!.tls, undefined);
});

test("nothing but a checked hostname reaches a rule", () => {
  assert.throws(() => buildDynamicConfig(site([{ id: A, hostname: "a.com`) || Host(`b.com", role: "primary", proxied: false }]), opts));
  assert.throws(() => buildDynamicConfig([{ id: "not-an-id", domains: [] }], opts));
  assert.throws(() => buildDynamicConfig([], { ...opts, certResolver: "x y" }));
});

test("the YAML file", () => {
  const y = toYaml(buildDynamicConfig(site([{ id: A, hostname: "example.com", role: "primary", proxied: false }]), opts));
  assert.match(y, /^# Written by Deploy King/);
  assert.match(y, /rule: "Host\(`example\.com`\)"/);
  assert.match(y, /entryPoints:\n\s+- "websecure"/);
  assert.match(y, /dk-domains-https:\n\s+redirectScheme:\n\s+scheme: "https"\n\s+permanent: true/);
  assert.equal(toYaml(buildDynamicConfig([], opts)).includes("routers: {}"), true, "an empty install still writes a valid file");
});
