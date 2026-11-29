import { db, platformSettings } from "@dbbkp/db";
import { decrypt, encrypt } from "@dbbkp/security";
import { eq } from "drizzle-orm";

/**
 * The server's link to a Deploy King control server, as the admin set it in the panel (Settings →
 * Control server). Kept in `platform_settings` (key "server_control"), the token encrypted with the
 * install's MASTER_KEY, and read into memory so every request can ask "is control on?" without a query.
 *
 * It wins over the installer's .env (SERVER_CONTROL, CONTROL_SERVER_URL, CONTROL_TOKEN,
 * CONTROL_ALLOW_INSECURE): linking, replacing the token or unlinking in the panel works at once,
 * with no restart and no editing of /opt/dbbkp/.env. With no row, the .env decides, as before.
 */
export const CONTROL_LINK_KEY = "server_control";

export type ControlLink =
  | { state: "linked"; url: string; token: string; allowInsecure: boolean; linkedAt: string; linkedBy: string | null; serverId?: string; email?: string }
  /** Unlinked in the panel: off, whatever the .env says. */
  | { state: "off"; unlinkedAt: string; unlinkedBy: string | null };

type Stored =
  | { state: "linked"; url: string; tokenEnc: unknown; allowInsecure: boolean; linkedAt: string; linkedBy: string | null; serverId?: string; email?: string }
  | { state: "off"; unlinkedAt: string; unlinkedBy: string | null };

export interface ControlLinkStore {
  load(): Promise<ControlLink | null>;
  save(link: ControlLink, userId: string | null): Promise<void>;
}

const dbStore: ControlLinkStore = {
  async load() {
    const [row] = await db.select().from(platformSettings).where(eq(platformSettings.key, CONTROL_LINK_KEY)).limit(1);
    const v = row?.value as Stored | undefined;
    if (!v || typeof v !== "object") return null;
    if (v.state === "off") return { state: "off", unlinkedAt: v.unlinkedAt, unlinkedBy: v.unlinkedBy ?? null };
    if (v.state === "linked" && typeof v.url === "string" && v.tokenEnc) {
      return { state: "linked", url: v.url, token: decrypt(v.tokenEnc as any), allowInsecure: !!v.allowInsecure, linkedAt: v.linkedAt, linkedBy: v.linkedBy ?? null, ...(v.serverId ? { serverId: v.serverId } : {}), ...(v.email ? { email: v.email } : {}) };
    }
    return null;
  },
  async save(link, userId) {
    const value: Stored =
      link.state === "linked"
        ? { state: "linked", url: link.url, tokenEnc: encrypt(link.token), allowInsecure: link.allowInsecure, linkedAt: link.linkedAt, linkedBy: link.linkedBy, ...(link.serverId ? { serverId: link.serverId } : {}), ...(link.email ? { email: link.email } : {}) }
        : link;
    await db
      .insert(platformSettings)
      .values({ key: CONTROL_LINK_KEY, value, updatedBy: userId, updatedAt: new Date() })
      .onConflictDoUpdate({ target: platformSettings.key, set: { value, updatedBy: userId, updatedAt: new Date() } });
  },
};

let store: ControlLinkStore = dbStore;
let cached: ControlLink | null = null;
let loadedAt = 0;
let timer: NodeJS.Timeout | null = null;

/** For tests: an in-memory store instead of the database. */
export function setControlLinkStoreForTests(s: ControlLinkStore | null) {
  store = s ?? dbStore;
  cached = null;
  loadedAt = 0;
}

/** What the panel set, from memory (null: nothing set, the .env decides). */
export function controlLink(): ControlLink | null {
  return cached;
}

/** Reads the link from the database. At start, after every change, and once a minute (a second API process). */
export async function loadControlLink(): Promise<ControlLink | null> {
  try {
    cached = await store.load();
    loadedAt = Date.now();
  } catch (e) {
    // Keep what was known; at the very start that is "nothing set" (the .env decides).
    console.warn(`[ServerControl] reading the link from the database failed: ${e instanceof Error ? e.message : e}`);
  }
  return cached;
}

export function keepControlLinkFresh() {
  if (timer) return;
  timer = setInterval(() => void loadControlLink(), 60_000);
  timer.unref?.();
}

export async function saveControlLink(link: ControlLink, userId: string | null): Promise<void> {
  await store.save(link, userId);
  cached = link;
  loadedAt = Date.now();
}

export const controlLinkLoadedAt = () => loadedAt;
