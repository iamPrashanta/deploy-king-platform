import { initTRPC, TRPCError } from "@trpc/server";
import jwt from "jsonwebtoken";

import { db, sessions, users } from "@dbbkp/db";
import { eq } from "drizzle-orm";
import { hasPermission } from "../utils/rbac";

import { JWT_SECRET } from "../config";
import { clientAddress } from "../services/clientAddress";

export type Context = {
  user: { 
    sub: string; 
    sid: string; 
    username: string; 
    role: string;
    mustChangePassword: boolean;
  } | null;
  ip: string | null;
  /** The browser or client, for the list of devices a member is signed in on. */
  userAgent?: string | null;
  /** Set when the call comes from an AI agent's token through /mcp (there is no browser session). */
  apiToken?: { id: string; scope: string } | null;
};

export function createContext({ req }: { req: any }): Context {
  const ip = clientAddress(req);
  const header = req.headers?.authorization as string | undefined;
  const userAgent = typeof req.headers?.["user-agent"] === "string" ? (req.headers["user-agent"] as string).slice(0, 500) : null;

  if (!header?.startsWith("Bearer ")) {
    return { user: null, ip, userAgent };
  }

  try {
    const token = header.slice(7);
    const payload = jwt.verify(token, JWT_SECRET) as any;

    return {
      user: {
        sub: payload.sub,
        sid: payload.sid,
        username: payload.username,
        role: payload.role,
        mustChangePassword: !!payload.mcp,
      },
      ip,
      userAgent,
    };
  } catch {
    return { user: null, ip, userAgent };
  }
}

const t = initTRPC.context<Context>().create();

export const router = t.router;
export const publicProcedure = t.procedure;

const FIRST_PASSWORD_PATHS = new Set(["auth.changePassword", "auth.firstPassword", "auth.keepFirstPassword"]);

export const protectedProcedure = t.procedure.use(async ({ ctx, next, path }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }

  if (ctx.apiToken) {
    // The token was checked when the /mcp request came in. There is no session to
    // refresh, but the user must still exist and must not be locked behind a password change.
    const [u] = await db.select({ mustChangePassword: users.mustChangePassword, suspendedAt: users.suspendedAt }).from(users).where(eq(users.id, ctx.user.sub)).limit(1);
    if (!u || u.suspendedAt) throw new TRPCError({ code: "UNAUTHORIZED" });
    if (u.mustChangePassword) throw new TRPCError({ code: "FORBIDDEN", message: "PASSWORD_ROTATION_REQUIRED" });
    return next();
  }

  try {
    // 1. Fetch Session AND User Flag from DB (Absolute Source of Truth)
    const [sessionWithUser] = await db
      .select({
        id: sessions.id,
        expiresAt: sessions.expiresAt,
        lastActivityAt: sessions.lastActivityAt,
        mustChangePassword: users.mustChangePassword,
        suspendedAt: users.suspendedAt,
        role: users.role,
      })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(eq(sessions.id, ctx.user.sid))
      .limit(1);

    if (!sessionWithUser) {
      throw new TRPCError({ code: "UNAUTHORIZED", message: "Session not found" });
    }
    if (sessionWithUser.suspendedAt) {
      throw new TRPCError({ code: "UNAUTHORIZED", message: "This account is suspended" });
    }
    // The role in the token can be out of date after an admin changed it; the database is the truth.
    ctx.user.role = sessionWithUser.role;

    // 2. Mandatory Password Rotation Enforcement (Real-time DB check)
    // What the first-password screen itself needs is open while the change is owed.
    if (sessionWithUser.mustChangePassword && !FIRST_PASSWORD_PATHS.has(path)) {
      throw new TRPCError({ 
        code: "FORBIDDEN", 
        message: "PASSWORD_ROTATION_REQUIRED" 
      });
    }

    const now = new Date();

    // 3. Absolute Expiry Check
    if (sessionWithUser.expiresAt < now) {
      await db.delete(sessions).where(eq(sessions.id, sessionWithUser.id));
      throw new TRPCError({ code: "UNAUTHORIZED", message: "Session expired" });
    }

    // 4. Idle Inactivity Check (30 minutes)
    const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
    if (now.getTime() - sessionWithUser.lastActivityAt.getTime() > IDLE_TIMEOUT_MS) {
      await db.delete(sessions).where(eq(sessions.id, sessionWithUser.id));
      throw new TRPCError({ 
        code: "UNAUTHORIZED", 
        message: "Session expired due to inactivity" 
      });
    }

    // 5. Update Activity
    await db.update(sessions)
      .set({ lastActivityAt: now })
      .where(eq(sessions.id, sessionWithUser.id));

    return next();
  } catch (err) {
    if (err instanceof TRPCError) throw err;
    console.error("[TRPC:Auth] Fatal middleware error:", err);
    throw new TRPCError({ 
      code: "INTERNAL_SERVER_ERROR", 
      message: "Authentication service unavailable" 
    });
  }
});

export const adminProcedure = protectedProcedure.use(async ({ ctx, next }) => {
  if (ctx.user?.role !== "admin") {
    throw new TRPCError({ code: "FORBIDDEN" });
  }
  return next();
});

/**
 * Procedural permission procedure.
 * Usage: permissionProcedure(PERMISSIONS.SITE_DEPLOY).query(...)
 */
export const permissionProcedure = (permission: string) =>
  protectedProcedure.use(async ({ ctx, next }) => {
    const allowed = await hasPermission(ctx.user!.sub, permission);
    if (!allowed) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: `Missing required permission: ${permission}`,
      });
    }
    return next();
  });