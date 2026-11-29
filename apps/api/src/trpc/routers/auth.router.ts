import { router, protectedProcedure, publicProcedure } from "../trpc";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db, users, sessions, auditLogs } from "@dbbkp/db";
import { and, eq, ne } from "drizzle-orm";
import { TRPCError } from "@trpc/server";

import { logAudit } from "@dbbkp/audit";
import { issueSession } from "../../services/team";
import * as twoStep from "../../services/twofactor";
import { limited } from "../../services/ratelimit";
import { checkPassword } from "../../services/signin";
import { canChangeLater, usesFirstPassword } from "../../services/firstPassword";

// ─── UTILITIES ───────────────────────────────────────────────────────────────

function deepClean(obj: any): any {
  if (obj === undefined) return null;
  if (obj === null) return null;
  if (Array.isArray(obj)) return obj.filter((v) => v !== undefined).map(deepClean);
  if (typeof obj === "object" && obj !== null) {
    if (obj instanceof Date) return obj;
    return Object.fromEntries(
      Object.entries(obj).filter(([_, v]) => v !== undefined).map(([k, v]) => [k, deepClean(v)])
    );
  }
  return obj;
}

function assertClean<T extends Record<string, any>>(obj: T): T {
  const cleaned = deepClean(obj);
  for (const [key, value] of Object.entries(cleaned)) {
    if (value === undefined) {
      throw new Error(`[DB Guard:Auth] Undefined value detected for key: "${key}"`);
    }
  }
  return cleaned;
}

// ─── ROUTER ──────────────────────────────────────────────────────────────────

export const authRouter = router({
  /**
   * Sign in. When the password is right:
   *  - no 2-step sign-in, and the team does not require it: a session ({ token, user });
   *  - 2-step sign-in is on: { step: "code", challenge }, then loginCode;
   *  - the team requires it and it is not set up: { step: "setup", challenge }, then setupStart and setupConfirm.
   */
  login: publicProcedure
    // device: the "known device" token this browser got at an earlier sign-in (services/signin.ts)
    .input(z.object({ username: z.string().max(200), password: z.string().max(500), device: z.string().max(300).optional() }))
    .mutation(async ({ ctx, input }) => {
      // Wrong passwords are limited per address and per account (services/signin.ts).
      const user = await checkPassword(input.username, input.password, { ip: ctx.ip, device: input.device });
      if (user.suspendedAt) throw new TRPCError({ code: "FORBIDDEN", message: "This account is suspended. Ask the owner of this panel." });
      const next = await twoStep.nextStep(user);
      if (next !== "none") return { step: next, challenge: twoStep.signChallenge(user.id, next) };
      return issueSession(user, { ip: ctx.ip, userAgent: ctx.userAgent, method: "password" });
    }),

  /** The second step: a code from the authenticator app, or a recovery code. Five wrong codes lock it for 15 minutes. */
  loginCode: publicProcedure
    .input(z.object({ challenge: z.string().min(20).max(2000), code: z.string().trim().min(6).max(20) }))
    .mutation(async ({ ctx, input }) => {
      const user = await twoStep.challengeUser(twoStep.readChallenge(input.challenge, "code"));
      // Five wrong codes lock the account's code entry; wrong codes from one address are limited across accounts too.
      const ok = await limited("code", ctx.ip, () => twoStep.verify(user.id, input.code));
      if (ok.method === "recovery code") logAudit("two_factor_recovery_used", { actorId: user.id, targetId: user.id, targetType: "user", targetName: user.username, metadata: { left: ok.recoveryLeft }, ip: ctx.ip ?? undefined });
      return { ...(await issueSession(user, { ip: ctx.ip, userAgent: ctx.userAgent, method: ok.method })), recoveryLeft: ok.recoveryLeft };
    }),

  /** Setting up 2-step sign-in during sign-in, when the team requires it. */
  setupStart: publicProcedure.input(z.object({ challenge: z.string().min(20).max(2000) })).mutation(async ({ input }) => {
    const user = await twoStep.challengeUser(twoStep.readChallenge(input.challenge, "setup"));
    const s = await twoStep.startSetup(user);
    return { qr: s.qr, secret: s.secret, uri: s.uri, username: user.username };
  }),

  setupConfirm: publicProcedure
    .input(z.object({ challenge: z.string().min(20).max(2000), code: z.string().trim().min(6).max(10) }))
    .mutation(async ({ ctx, input }) => {
      const user = await twoStep.challengeUser(twoStep.readChallenge(input.challenge, "setup"));
      const { recoveryCodes } = await limited("code", ctx.ip, () => twoStep.confirmSetup(user.id, input.code));
      logAudit("two_factor_enable", { actorId: user.id, targetId: user.id, targetType: "user", targetName: user.username, metadata: { duringSignIn: true }, ip: ctx.ip ?? undefined });
      return { recoveryCodes, ...(await issueSession(user, { ip: ctx.ip, userAgent: ctx.userAgent, method: "2-step" })) };
    }),

  /**
   * Sign out: the server-side session ends, so the token stops working everywhere at once. Before, the
   * panel only forgot the token, and a copy of it kept working until it was idle for 30 minutes. Public
   * on purpose: it only ends the session of the (signature-checked) token it is called with.
   */
  logout: publicProcedure.mutation(async ({ ctx }) => {
    if (ctx.user?.sid && !ctx.apiToken) await db.delete(sessions).where(and(eq(sessions.id, ctx.user.sid), eq(sessions.userId, ctx.user.sub)));
    return { success: true };
  }),

  // Get current user (Verifies session via tRPC middleware)
  me: protectedProcedure.query(async ({ ctx }) => {
    const [user] = await db.select({
      id: users.id, 
      username: users.username,
      email: users.email, 
      role: users.role, 
      createdAt: users.createdAt,
      mustChangePassword: users.mustChangePassword,
      passwordHash: users.passwordHash,
    }).from(users).where(eq(users.id, ctx.user.sub)).limit(1);

    if (!user) throw new TRPCError({ code: "NOT_FOUND" });
    const { passwordHash, ...rest } = user;
    // For the banner "You are still using the first password from the install".
    return { ...rest, usingFirstPassword: await usesFirstPassword(passwordHash) };
  }),

  /** For the password screen: is the change forced, and may it be put off ("Change later")? */
  firstPassword: protectedProcedure.query(async ({ ctx }) => {
    const [u] = await db.select({ must: users.mustChangePassword, hash: users.passwordHash }).from(users).where(eq(users.id, ctx.user.sub)).limit(1);
    if (!u) throw new TRPCError({ code: "UNAUTHORIZED" });
    return { mustChange: !!u.must, canChangeLater: await canChangeLater({ mustChangePassword: u.must, passwordHash: u.hash }), usingFirstPassword: await usesFirstPassword(u.hash) };
  }),

  /** "Change later": only while the password is still the installer's random first one. Audited every time. */
  keepFirstPassword: protectedProcedure.mutation(async ({ ctx }) => {
    if (ctx.apiToken) throw new TRPCError({ code: "FORBIDDEN", message: "Only in the panel." });
    const [u] = await db.select().from(users).where(eq(users.id, ctx.user.sub)).limit(1);
    if (!u) throw new TRPCError({ code: "UNAUTHORIZED" });
    if (!(await canChangeLater(u))) throw new TRPCError({ code: "FORBIDDEN", message: "Choose a new password now. Putting it off is only possible for the first password from the install." });
    await db.update(users).set({ mustChangePassword: false, updatedAt: new Date() }).where(eq(users.id, u.id));
    logAudit("first_password_kept", { actorId: u.id, actorEmail: u.email, targetId: u.id, targetType: "user", targetName: u.username, ip: ctx.ip ?? undefined, userAgent: ctx.userAgent ?? undefined });
    return { success: true };
  }),

  // Change Password. The current password is asked for (a stolen session must not be able to lock the
  // owner out), except in the forced change right after the first sign-in, where it was just typed.
  changePassword: protectedProcedure
    .input(z.object({ newPassword: z.string().min(12, "Use at least 12 characters.").max(200), currentPassword: z.string().max(500).optional() }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.apiToken) throw new TRPCError({ code: "FORBIDDEN", message: "The password can only be changed in the panel." });
      const [me] = await db.select({ hash: users.passwordHash, must: users.mustChangePassword }).from(users).where(eq(users.id, ctx.user.sub)).limit(1);
      if (!me) throw new TRPCError({ code: "UNAUTHORIZED" });
      if (!me.must) {
        if (!input.currentPassword || !(await bcrypt.compare(input.currentPassword, me.hash))) throw new TRPCError({ code: "BAD_REQUEST", message: "Your current password is not right." });
      }
      if (await bcrypt.compare(input.newPassword, me.hash)) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a new password, not the one you have now." });
      const passwordHash = await bcrypt.hash(input.newPassword, 12);
      
      await db.update(users).set({ passwordHash, mustChangePassword: false, updatedAt: new Date() }).where(eq(users.id, ctx.user.sub));
      logAudit("password_changed", { actorId: ctx.user.sub, targetId: ctx.user.sub, targetType: "user", targetName: ctx.user.username, metadata: { forced: !!me.must }, ip: ctx.ip ?? undefined });
      // Every other session ends; this one stays, so the person goes on working ("Sign in with the new password next time").
      await db.delete(sessions).where(and(eq(sessions.userId, ctx.user.sub), ne(sessions.id, ctx.user.sid)));

      return { success: true };
    }),
});
