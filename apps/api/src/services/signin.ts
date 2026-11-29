import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { db, users } from "@dbbkp/db";
import { JWT_SECRET } from "../config";
import { checkLimit, noteFailure } from "./ratelimit";

/**
 * Password sign-in, shared by the panel (auth.login) and the older REST route.
 *
 * Two brakes on guessing:
 *  - per address (services/ratelimit.ts), which stops one machine trying many accounts;
 *  - per account: 10 wrong passwords in 15 minutes. That one works even when the attacker changes address
 *    for every try. So that it cannot lock the real person out, a browser that signed in to this account
 *    before carries a "known device" token and has a counter of its own.
 * An unknown user name costs the same bcrypt work as a wrong password, so timing does not tell which names exist.
 */

const DEVICE_KEY = crypto.createHmac("sha256", JWT_SECRET).update("dk-known-device").digest();
const DUMMY_HASH = bcrypt.hashSync("dk-no-such-user-" + crypto.randomBytes(8).toString("hex"), 12);

/** A token the panel keeps after a sign-in: proves "this browser signed in to this account before". */
export function newDeviceToken(userId: string): string {
  const nonce = crypto.randomBytes(12).toString("base64url");
  const mac = crypto.createHmac("sha256", DEVICE_KEY).update(`${userId}.${nonce}`).digest("base64url");
  return `dkd_${userId}.${nonce}.${mac}`;
}

/** The user a device token was made for, or null when it is not one of ours. */
export function deviceOwner(token: unknown): string | null {
  if (typeof token !== "string" || token.length > 300 || !token.startsWith("dkd_")) return null;
  const [userId, nonce, mac] = token.slice(4).split(".");
  if (!userId || !nonce || !mac) return null;
  const want = crypto.createHmac("sha256", DEVICE_KEY).update(`${userId}.${nonce}`).digest();
  const got = Buffer.from(mac, "base64url");
  return got.length === want.length && crypto.timingSafeEqual(got, want) ? userId : null;
}

export const accountKey = (username: string, device: unknown, userId: string | null) =>
  userId && deviceOwner(device) === userId ? `device:${crypto.createHash("sha256").update(String(device)).digest("hex").slice(0, 32)}` : `account:${username.trim().toLowerCase().slice(0, 100)}`;

/** Checks a user name and password. Returns the user, or throws UNAUTHORIZED / TOO_MANY_REQUESTS. */
export async function checkPassword(username: string, password: string, opts: { ip: string | null; device?: unknown }) {
  checkLimit("password", opts.ip);
  const [user] = await db.select().from(users).where(eq(users.username, username)).limit(1);
  const key = accountKey(username, opts.device, user?.id ?? null);
  try {
    checkLimit("account", key);
  } catch {
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many wrong passwords for this account. Try again in 15 minutes, or sign in from a browser you used before." });
  }
  const valid = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !valid) {
    noteFailure("password", opts.ip);
    noteFailure("account", key);
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid credentials" });
  }
  return user;
}
