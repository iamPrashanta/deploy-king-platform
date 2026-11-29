import net from "node:net";
import { domainToASCII, domainToUnicode } from "node:url";

/**
 * Hostnames of custom domains.
 *
 * A hostname ends up inside a Traefik `Host()` rule and in DNS requests, so everything downstream
 * works only with a value that passed parseHostname(): lower case, ASCII (an international name in
 * its xn-- form), labels of letters, digits and dashes.
 */

/** RFC 1123: labels of 1-63 letters, digits and dashes, not starting or ending with a dash; at least two labels. */
const HOSTNAME_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Endings that never resolve on the public internet, so they could never pass the DNS check. */
const PRIVATE_ENDINGS = ["localhost", "local", "internal", "invalid", "test", "example", "lan", "home", "arpa", "onion"];

export type ParsedHostname = { ok: true; hostname: string; unicode: string } | { ok: false; problem: string };

export function isHostname(value: unknown): value is string {
  return typeof value === "string" && HOSTNAME_RE.test(value);
}

/** Throws unless the value is a checked hostname. For the places that build proxy rules and DNS requests. */
export function assertHostname(value: unknown): string {
  if (!isHostname(value)) throw new Error("Not a valid hostname");
  return value;
}

/** How a name is shown to people: xn--mnchen-3ya.de as münchen.de. */
export function displayHostname(hostname: string): string {
  return domainToUnicode(hostname) || hostname;
}

/**
 * What people paste is often an address, not a name: "https://Example.com/pricing". This keeps the
 * name only. It does not decide whether the name is valid.
 */
function strip(input: string): string {
  let v = input.trim().toLowerCase();
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // scheme
  v = v.replace(/[/?#].*$/, ""); // path, query, fragment
  v = v.replace(/^[^@]*@/, ""); // user:password@
  if (!v.startsWith("[")) v = v.replace(/:\d{1,5}$/, ""); // port
  v = v.replace(/\.+$/, ""); // the root dot
  return v;
}

/** Checks what a person typed and returns the hostname to store, or one sentence that says what is wrong. */
export function parseHostname(input: unknown): ParsedHostname {
  if (typeof input !== "string" || !input.trim()) return { ok: false, problem: "Type a domain name, for example example.com." };
  if (input.length > 2000) return { ok: false, problem: "That is too long for a domain name." };
  const typed = strip(input);
  if (!typed) return { ok: false, problem: "Type a domain name, for example example.com." };
  if (typed.includes("*")) {
    return { ok: false, problem: "Wildcard domains (*.example.com) are not supported yet. Add each name on its own." };
  }
  if (net.isIP(typed) || net.isIP(typed.replace(/^\[|\]$/g, "")) || /^\d+(\.\d+){3}$/.test(typed)) {
    return { ok: false, problem: "Use a domain name, not an IP address." };
  }
  if (/[\s,;]/.test(typed)) return { ok: false, problem: "Add one domain name at a time, without spaces." };
  const invalid = { ok: false as const, problem: `"${input.trim().slice(0, 80)}" is not a valid domain name. Use letters, digits and dashes, for example app.example.com.` };
  if (typed.includes("_")) return invalid;
  // International names (münchen.de) are stored the way DNS stores them (xn--mnchen-3ya.de).
  const ascii = /^[\x00-\x7f]+$/.test(typed) ? typed : domainToASCII(typed);
  if (!ascii) return invalid;
  if (!ascii.includes(".")) return { ok: false, problem: "A domain name has a dot in it, for example example.com." };
  if (ascii.length > 253) return { ok: false, problem: "A domain name can be 253 characters at most." };
  if (ascii.split(".").some((label) => label.length > 63)) return { ok: false, problem: "Each part of a domain name can be 63 characters at most." };
  if (!HOSTNAME_RE.test(ascii)) return invalid;
  const ending = ascii.split(".").pop()!;
  if (PRIVATE_ENDINGS.includes(ending)) {
    return { ok: false, problem: `Names ending in .${ending} cannot be reached from the internet. Use a domain you own.` };
  }
  return { ok: true, hostname: ascii, unicode: displayHostname(ascii) };
}

/**
 * Second-level endings under a country code that registries sell names under: example.co.uk,
 * example.com.au. Not the full public suffix list; a connected Cloudflare zone is the exact answer
 * and wins over this (see `zones`).
 */
const SECOND_LEVEL = new Set([
  "ac", "biz", "co", "com", "edu", "firm", "gen", "go", "gob", "gov", "gv", "id", "ind", "info", "ltd", "me", "mil", "ne", "net", "nhs", "nic", "nom", "or", "org", "plc", "res", "sch", "web",
]);

/**
 * The domain a name was registered as: app.example.com -> example.com, shop.example.co.uk -> example.co.uk.
 * `zones` are DNS zones known for sure (from Cloudflare); the longest one the name falls under wins.
 */
export function registrableDomain(hostname: string, zones: readonly string[] = []): string {
  const zone = zoneOf(hostname, zones);
  if (zone) return zone;
  const labels = hostname.split(".");
  if (labels.length <= 2) return hostname;
  const tld = labels[labels.length - 1]!;
  const second = labels[labels.length - 2]!;
  const take = tld.length === 2 && SECOND_LEVEL.has(second) ? 3 : 2;
  return labels.slice(-take).join(".");
}

/** The longest known zone this name is, or falls under. */
export function zoneOf(hostname: string, zones: readonly string[]): string | null {
  let best: string | null = null;
  for (const z of zones) {
    if ((hostname === z || hostname.endsWith("." + z)) && (!best || z.length > best.length)) best = z;
  }
  return best;
}

/** example.com, example.co.uk: the name itself is the registered domain. */
export function isApex(hostname: string, zones: readonly string[] = []): boolean {
  if (registrableDomain(hostname, zones) !== hostname) return false;
  // "co.uk" on its own is a registry ending, not somebody's domain.
  const labels = hostname.split(".");
  return !(labels.length === 2 && labels[1]!.length === 2 && SECOND_LEVEL.has(labels[0]!));
}

/** The record name as DNS providers show it: "@" for the domain itself, "www", "app.eu". */
export function relativeName(hostname: string, zone: string): string {
  if (hostname === zone) return "@";
  return hostname.endsWith("." + zone) ? hostname.slice(0, -zone.length - 1) : hostname;
}

/**
 * The other half of a www pair, or null when there is none to offer:
 *   example.com      -> www.example.com   (only for a registered domain itself)
 *   www.example.com  -> example.com
 *   app.example.com  -> null
 */
export function wwwPartner(hostname: string, zones: readonly string[] = []): string | null {
  if (hostname.startsWith("www.")) {
    const bare = hostname.slice(4);
    if (!isHostname(bare)) return null;
    const labels = bare.split(".");
    if (labels.length === 2 && labels[1]!.length === 2 && SECOND_LEVEL.has(labels[0]!)) return null; // www.co.uk
    return bare;
  }
  if (!isApex(hostname, zones)) return null;
  const www = "www." + hostname;
  return isHostname(www) ? www : null;
}

/** True when the two names are a www pair (in either order). */
export function isWwwPair(a: string, b: string): boolean {
  return a === "www." + b || b === "www." + a;
}
