import { eq } from "drizzle-orm";
import { db, platformSettings } from "@dbbkp/db";
import { decrypt, encrypt, type EncryptedPayload } from "@dbbkp/security";
import { createCloudflare, type CloudflareClient, type CloudflareZone } from "./cloudflare";
import { canonicalIp, isPrivateIp } from "./ip";
import net from "node:net";

/**
 * Settings › Domains: the Cloudflare token and this server's public addresses, kept in
 * platform_settings like the other panel settings. The token is stored encrypted with MASTER_KEY and
 * never leaves this file in clear text except inside the Cloudflare client.
 */

export const DOMAINS_KEY = "domains";

export type DomainSettingsStored = {
  cloudflare: { token: EncryptedPayload; hint: string; verifiedAt: string; zones: CloudflareZone[] } | null;
  /** Set by an admin when detection gets it wrong (a server behind a load balancer, say). */
  ipv4: string[];
  ipv6: string[];
};

const EMPTY: DomainSettingsStored = { cloudflare: null, ipv4: [], ipv6: [] };

export async function readDomainSettings(): Promise<DomainSettingsStored> {
  const [row] = await db.select().from(platformSettings).where(eq(platformSettings.key, DOMAINS_KEY)).limit(1);
  const v = (row?.value ?? {}) as Partial<DomainSettingsStored>;
  return { cloudflare: v.cloudflare ?? null, ipv4: v.ipv4 ?? [], ipv6: v.ipv6 ?? [] };
}

async function writeDomainSettings(value: DomainSettingsStored, userId?: string | null) {
  await db
    .insert(platformSettings)
    .values({ key: DOMAINS_KEY, value, updatedBy: userId ?? null })
    .onConflictDoUpdate({ target: platformSettings.key, set: { value, updatedBy: userId ?? null, updatedAt: new Date() } });
}

// ─── Cloudflare ──────────────────────────────────────────────────────────────

/** "…a1b2": enough to tell two tokens apart, nothing to use. */
export const tokenHint = (token: string) => `…${token.slice(-4)}`;

export type CloudflareSource = { client: CloudflareClient; source: "panel" | "env"; zones: CloudflareZone[] | null; envZoneId: string | null };

let fetchForCloudflare: typeof fetch | undefined;
/** Tests replace Cloudflare's fetch here. */
export function setCloudflareFetch(f: typeof fetch | undefined) {
  fetchForCloudflare = f;
}

/**
 * The Cloudflare connection to use: the one saved in the panel, else the older CLOUDFLARE_API_TOKEN
 * (with CLOUDFLARE_ZONE_ID) from the environment, else none.
 */
export async function cloudflareConnection(): Promise<CloudflareSource | null> {
  const s = await readDomainSettings();
  if (s.cloudflare) {
    const token = decrypt(s.cloudflare.token);
    return { client: createCloudflare(token, { fetch: fetchForCloudflare }), source: "panel", zones: s.cloudflare.zones, envZoneId: null };
  }
  const envToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (envToken) {
    try {
      return { client: createCloudflare(envToken, { fetch: fetchForCloudflare }), source: "env", zones: null, envZoneId: process.env.CLOUDFLARE_ZONE_ID?.trim() || null };
    } catch {
      return null;
    }
  }
  return null;
}

/** Checks the token with Cloudflare, then stores it. Returns the zones it can see. */
export async function connectCloudflare(token: string, userId?: string | null) {
  const client = createCloudflare(token.trim(), { fetch: fetchForCloudflare });
  const zones = await client.listZones();
  const s = await readDomainSettings();
  await writeDomainSettings({ ...s, cloudflare: { token: encrypt(token.trim()), hint: tokenHint(token.trim()), verifiedAt: new Date().toISOString(), zones } }, userId);
  return zones;
}

/** Lists the zones again with the saved token and keeps the list. */
export async function refreshCloudflareZones(userId?: string | null) {
  const s = await readDomainSettings();
  if (!s.cloudflare) return null;
  const zones = await createCloudflare(decrypt(s.cloudflare.token), { fetch: fetchForCloudflare }).listZones();
  await writeDomainSettings({ ...s, cloudflare: { ...s.cloudflare, zones, verifiedAt: new Date().toISOString() } }, userId);
  return zones;
}

export async function disconnectCloudflare(userId?: string | null) {
  const s = await readDomainSettings();
  await writeDomainSettings({ ...s, cloudflare: null }, userId);
}

// ─── This server's public addresses ──────────────────────────────────────────

let detected: { at: number; ipv4: string[]; ipv6: string[] } | null = null;
let fetchForDetect: typeof fetch | undefined;
/** Tests replace the address detection here, or switch it off with a fetch that fails. */
export function setAddressDetection(f: typeof fetch | undefined) {
  fetchForDetect = f;
  detected = null;
}

const fromEnv = (names: string[], fam: 4 | 6) =>
  names
    .flatMap((n) => (process.env[n] ?? "").split(/[\s,]+/))
    .filter((v) => net.isIP(v) === fam && !isPrivateIp(v))
    .map(canonicalIp);

async function detect(url: string, fam: 4 | 6): Promise<string | null> {
  try {
    const res = await (fetchForDetect ?? fetch)(url, { signal: AbortSignal.timeout(3000) });
    const ip = (await res.text()).trim();
    return res.ok && net.isIP(ip) === fam && !isPrivateIp(ip) ? canonicalIp(ip) : null;
  } catch {
    return null;
  }
}

export type ServerAddressInfo = { ipv4: string[]; ipv6: string[]; source: "settings" | "environment" | "detected" | "unknown" };

/**
 * Where a domain must point: what an admin saved, else DBBKP_PUBLIC_IP / SERVER_IP from the
 * environment (the installer finds it), else what the server looks like from outside (asked once an hour).
 */
export async function serverAddresses(): Promise<ServerAddressInfo> {
  const s = await readDomainSettings();
  if (s.ipv4.length || s.ipv6.length) return { ipv4: s.ipv4, ipv6: s.ipv6, source: "settings" };
  const env4 = fromEnv(["DBBKP_PUBLIC_IP", "SERVER_IP"], 4);
  const env6 = fromEnv(["DBBKP_PUBLIC_IPV6", "DBBKP_PUBLIC_IP", "SERVER_IP"], 6);
  if (env4.length || env6.length) return { ipv4: env4, ipv6: env6, source: "environment" };
  if (process.env.DBBKP_DETECT_PUBLIC_IP === "false") return { ipv4: [], ipv6: [], source: "unknown" };
  if (!detected || Date.now() - detected.at > 3600_000 || (!detected.ipv4.length && !detected.ipv6.length && Date.now() - detected.at > 60_000)) {
    const [v4, v6] = await Promise.all([detect("https://api.ipify.org", 4), detect("https://api6.ipify.org", 6)]);
    detected = { at: Date.now(), ipv4: v4 ? [v4] : [], ipv6: v6 ? [v6] : [] };
  }
  return { ipv4: detected.ipv4, ipv6: detected.ipv6, source: detected.ipv4.length || detected.ipv6.length ? "detected" : "unknown" };
}

/** Empty lists go back to detection. */
export async function saveServerAddresses(input: { ipv4: string[]; ipv6: string[] }, userId?: string | null) {
  const clean = (list: string[], fam: 4 | 6) => {
    const out: string[] = [];
    for (const raw of list) {
      const ip = raw.trim();
      if (!ip) continue;
      if (net.isIP(ip) !== fam) throw new Error(`${ip.slice(0, 60)} is not an IPv${fam} address.`);
      if (isPrivateIp(ip)) throw new Error(`${ip} is a private address. Use the address the internet reaches this server on.`);
      if (!out.includes(canonicalIp(ip))) out.push(canonicalIp(ip));
    }
    return out.slice(0, 4);
  };
  const ipv4 = clean(input.ipv4, 4);
  const ipv6 = clean(input.ipv6, 6);
  const s = await readDomainSettings();
  await writeDomainSettings({ ...s, ipv4, ipv6 }, userId);
  return { ipv4, ipv6 };
}

