import net from "node:net";

/**
 * IP address helpers for the DNS check: is an address one of Cloudflare's, is it private, are two
 * addresses the same one.
 */

const family = (ip: string) => (net.isIPv6(ip) ? "ipv6" : "ipv4");

function blockList(cidrs: readonly string[]): net.BlockList {
  const list = new net.BlockList();
  for (const cidr of cidrs) {
    const [address, prefix] = cidr.split("/");
    list.addSubnet(address!, Number(prefix), family(address!));
  }
  return list;
}

/**
 * The addresses Cloudflare's proxy answers from, as published at https://www.cloudflare.com/ips/
 * (read 28 Nov 2026). A name that resolves into these goes through Cloudflare; DNS cannot show which
 * server Cloudflare sends it to.
 */
export const CLOUDFLARE_RANGES = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
  "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
] as const;

/** Addresses that are not on the public internet: private networks, this machine, link-local, carrier NAT. */
const PRIVATE_RANGES = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/3",
  "::/127", "fc00::/7", "fe80::/10", "ff00::/8",
] as const;

const cloudflare = blockList(CLOUDFLARE_RANGES);
const privateNets = blockList(PRIVATE_RANGES);

export const isIp = (value: unknown): value is string => typeof value === "string" && net.isIP(value) !== 0;

export function isCloudflareIp(ip: string): boolean {
  return isIp(ip) && cloudflare.check(ip, family(ip));
}

export function isPrivateIp(ip: string): boolean {
  return isIp(ip) && privateNets.check(ip, family(ip));
}

/** One spelling per address, so "2001:DB8::1" and "2001:db8:0:0:0:0:0:1" compare equal. */
export function canonicalIp(ip: string): string {
  if (net.isIPv4(ip)) return ip;
  if (!net.isIPv6(ip)) return ip.toLowerCase();
  // Write out the groups "::" stands for, and drop leading zeros.
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return groups.map((g) => (g.replace(/^0+(?=.)/, "") || "0")).join(":");
}

export function sameIp(a: string, b: string): boolean {
  return canonicalIp(a) === canonicalIp(b);
}

export function hasIp(list: readonly string[], ip: string): boolean {
  return list.some((x) => sameIp(x, ip));
}
