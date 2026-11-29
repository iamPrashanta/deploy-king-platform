import { assertHostname } from "./hostname";

/**
 * The proxy's routes for custom domains.
 *
 * An app's own address (<name>.<base domain>) is routed by labels on its container. Custom domains
 * are routed from a file instead (Traefik's file provider, which watches the folder), so adding,
 * removing or redirecting a domain never restarts the app: the routers here point at the service
 * the container's labels already define ("site-<id>@docker"), which follows every deploy by itself.
 *
 * Only hostnames whose DNS was seen pointing here are passed in. A router with a certificate
 * resolver makes Traefik ask Let's Encrypt at once, and a failed attempt counts against its limits.
 */

export type RouteDomain = {
  id: string;
  hostname: string;
  role: "primary" | "alias" | "redirect";
  /** The name resolves to Cloudflare's proxy: Cloudflare serves the visitor's certificate, none is requested here. */
  proxied: boolean;
};

export type RouteSite = { id: string; domains: RouteDomain[] };

export type RouteOptions = {
  /** HTTPS is on for this server (DBBKP_TLS). */
  tls: boolean;
  certResolver: string;
  entryWeb: string;
  entryWebSecure: string;
  /** The port visitors reach plain HTTP on; only used for redirect targets when HTTPS is off. */
  publicHttpPort: number;
};

export type TraefikConfig = {
  http: {
    routers: Record<string, Record<string, unknown>>;
    middlewares: Record<string, Record<string, unknown>>;
  };
};

export const HTTPS_REDIRECT = "dk-domains-https";

const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function assertId(id: string): string {
  if (!ID_RE.test(id)) throw new Error("Not a valid id");
  return id;
}

function assertName(name: string, what: string): string {
  if (!NAME_RE.test(name)) throw new Error(`Not a valid ${what}`);
  return name;
}

/** The service Traefik builds from the container's labels (see traefikLabels in the hosting worker). */
export const siteServiceName = (siteId: string) => `site-${assertId(siteId).slice(0, 8)}@docker`;

/** Stable per hostname, so a change to one domain leaves the other routers as they are. */
export const routerName = (domainId: string) => `dkd-${assertId(domainId).replace(/-/g, "").slice(0, 16)}`;

/** The rule is built from a checked hostname only: letters, digits, dashes and dots cannot break out of the backticks. */
const hostRule = (hostname: string) => "Host(`" + assertHostname(hostname) + "`)";

export function buildDynamicConfig(sites: readonly RouteSite[], o: RouteOptions): TraefikConfig {
  const web = assertName(o.entryWeb, "entry point");
  const websecure = assertName(o.entryWebSecure, "entry point");
  const resolver = assertName(o.certResolver, "certificate resolver");
  const routers: TraefikConfig["http"]["routers"] = {};
  const middlewares: TraefikConfig["http"]["middlewares"] = {
    // Always present, so the file is never empty.
    [HTTPS_REDIRECT]: { redirectScheme: { scheme: "https", permanent: true } },
  };

  for (const site of [...sites].sort((x, y) => x.id.localeCompare(y.id))) {
    const service = siteServiceName(site.id);
    const primary = site.domains.find((d) => d.role === "primary");
    for (const d of [...site.domains].sort((x, y) => x.hostname.localeCompare(y.hostname))) {
      const name = routerName(d.id);
      const rule = hostRule(d.hostname);
      // A redirect needs somewhere to go: until the primary is routed too, the name serves the app itself.
      const redirectTo = d.role === "redirect" && primary && primary.id !== d.id ? assertHostname(primary.hostname) : null;
      let target = service;
      let redirect: string[] = [];
      if (redirectTo) {
        const port = !o.tls && o.publicHttpPort && o.publicHttpPort !== 80 ? `:${Math.trunc(o.publicHttpPort)}` : "";
        middlewares[`${name}-to`] = {
          // Permanent, and the path and query are kept: /pricing?plan=pro stays /pricing?plan=pro.
          redirectRegex: { regex: "^https?://[^/]+(.*)$", replacement: `${o.tls ? "https" : "http"}://${redirectTo}${port}\${1}`, permanent: true },
        };
        redirect = [`${name}-to`];
        target = "noop@internal";
      }

      if (!o.tls) {
        routers[name] = { rule, entryPoints: [web], service: target, ...(redirect.length ? { middlewares: redirect } : {}) };
        continue;
      }
      // HTTPS. Behind Cloudflare's proxy no certificate is requested: Let's Encrypt's check cannot reach
      // this server through it, and visitors get Cloudflare's certificate.
      routers[name] = {
        rule,
        entryPoints: [websecure],
        service: target,
        ...(redirect.length ? { middlewares: redirect } : {}),
        tls: d.proxied ? {} : { certResolver: resolver },
      };
      // Plain HTTP: straight to the redirect target, or to HTTPS. Behind Cloudflare it serves as it is,
      // because Cloudflare may reach this server over HTTP for a visitor who is on HTTPS (its "Flexible"
      // setting), and sending that back to HTTPS would loop for ever.
      const httpMiddlewares = redirect.length ? redirect : d.proxied ? [] : [HTTPS_REDIRECT];
      routers[`${name}-http`] = { rule, entryPoints: [web], service: target, ...(httpMiddlewares.length ? { middlewares: httpMiddlewares } : {}) };
    }
  }
  return { http: { routers, middlewares } };
}

// ─── YAML ────────────────────────────────────────────────────────────────────

const KEY_RE = /^[A-Za-z0-9_@-]+$/;

function emit(value: unknown, indent: string, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) out.push(`${indent}- ${scalar(item)}`);
    return;
  }
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (!KEY_RE.test(key)) throw new Error("Not a valid key");
    if (v !== null && typeof v === "object") {
      const empty = Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0;
      if (empty) out.push(`${indent}${key}: ${Array.isArray(v) ? "[]" : "{}"}`);
      else {
        out.push(`${indent}${key}:`);
        emit(v, indent + "  ", out);
      }
    } else out.push(`${indent}${key}: ${scalar(v)}`);
  }
}

function scalar(v: unknown): string {
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  if (typeof v === "string") return JSON.stringify(v); // a JSON string is a valid double-quoted YAML string
  throw new Error("Not a value that can be written");
}

/** The file Traefik reads. Small on purpose: maps, lists of strings, strings, numbers and booleans. */
export function toYaml(config: TraefikConfig): string {
  const out = ["# Written by Deploy King (custom domains). Do not edit: it is replaced whenever a domain changes."];
  emit(config, "", out);
  return out.join("\n") + "\n";
}
