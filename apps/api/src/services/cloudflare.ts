import { RECORD_COMMENT, createCloudflare, type CloudflareRecord } from "@dbbkp/domains";

/**
 * The older Cloudflare setting: one token and one zone from the environment (CLOUDFLARE_API_TOKEN,
 * CLOUDFLARE_ZONE_ID), used for an app's built-in address when it is created and deleted. Kept working
 * as it was; the calls now go through the one Cloudflare client (@dbbkp/domains), with time limits and
 * readable errors. Custom domains and the token saved in Settings › Domains do not use this file.
 */

export type DnsRecord = CloudflareRecord;

function client() {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not configured");
  return createCloudflare(token.trim());
}

function zoneId() {
  const zone = process.env.CLOUDFLARE_ZONE_ID;
  if (!zone) throw new Error("CLOUDFLARE_ZONE_ID is not configured");
  return zone.trim();
}

export const cloudflare = {
  isEnabled(): boolean {
    return !!process.env.CLOUDFLARE_API_TOKEN && !!process.env.CLOUDFLARE_ZONE_ID;
  },

  /** The A, AAAA and CNAME records of one name. */
  async listRecords(name: string): Promise<DnsRecord[]> {
    if (!this.isEnabled()) return [];
    return client().recordsFor(zoneId(), name);
  },

  async createRecord(type: "A" | "AAAA" | "CNAME", name: string, content: string, proxied = false): Promise<DnsRecord> {
    return client().createRecord(zoneId(), { type, name, content, proxied });
  },

  /** Deletes the name's records that Deploy King made (by their comment), never one made by hand. */
  async deleteRecordByName(name: string): Promise<void> {
    const c = client();
    for (const r of await c.recordsFor(zoneId(), name)) {
      if (r.comment === RECORD_COMMENT || r.comment === "Created by DBBKP Platform") await c.deleteRecord(zoneId(), r.id, name);
    }
  },
};
