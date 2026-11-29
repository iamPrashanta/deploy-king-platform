import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { logAudit } from "@dbbkp/audit";
import { adminProcedure, router } from "../trpc";
import { ControlPanelError, controlStatus, linkControl, startControlTrial, unlinkControl, verifyControlTrial } from "../../services/controlPanel";

/**
 * Settings → Control server: this server's link to a Deploy King control server (services/controlPanel.ts).
 * Admins only, in the panel only (not through an agent token). The mutations need no ticket (see
 * packages/tickets/src/table.ts): a revoked token must be replaceable while the control server refuses.
 */
const panelOnly = (ctx: { apiToken?: unknown }) => {
  if (ctx.apiToken) throw new TRPCError({ code: "FORBIDDEN", message: "The control server link can only be changed in the panel." });
};
const run = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ControlPanelError) throw new TRPCError({ code: "BAD_REQUEST", message: e.message, cause: e });
    throw e;
  }
};
const Url = z.string().trim().min(1).max(300);
const Insecure = z.boolean().default(false);

export const controlRouter = router({
  status: adminProcedure.query(() => controlStatus()),

  link: adminProcedure.input(z.object({ url: Url, token: z.string().trim().min(1).max(300), allowInsecure: Insecure })).mutation(async ({ ctx, input }) => {
    panelOnly(ctx);
    const out = await run(() => linkControl(input as { url: string; token: string; allowInsecure: boolean }, ctx.user!.sub));
    logAudit("control_linked", { actorId: ctx.user!.sub, targetType: "platform", targetName: "control-server", metadata: { url: out.url, account: out.account?.email ?? null, allowInsecure: input.allowInsecure }, ip: ctx.ip ?? undefined });
    return out;
  }),

  trialStart: adminProcedure.input(z.object({ url: Url, email: z.string().trim().min(3).max(200), allowInsecure: Insecure })).mutation(async ({ ctx, input }) => {
    panelOnly(ctx);
    return run(() => startControlTrial(input as { url: string; email: string; allowInsecure: boolean }));
  }),

  trialVerify: adminProcedure.input(z.object({ url: Url, email: z.string().trim().min(3).max(200), code: z.string().trim().min(1).max(20), allowInsecure: Insecure })).mutation(async ({ ctx, input }) => {
    panelOnly(ctx);
    const out = await run(() => verifyControlTrial(input as { url: string; email: string; code: string; allowInsecure: boolean }, ctx.user!.sub));
    logAudit("control_linked", { actorId: ctx.user!.sub, targetType: "platform", targetName: "control-server", metadata: { url: out.url, account: out.account?.email ?? null, trial: true }, ip: ctx.ip ?? undefined });
    return out;
  }),

  unlink: adminProcedure.input(z.object({ confirm: z.literal("unlink") })).mutation(async ({ ctx }) => {
    panelOnly(ctx);
    const out = await run(() => unlinkControl(ctx.user!.sub));
    logAudit("control_unlinked", { actorId: ctx.user!.sub, targetType: "platform", targetName: "control-server", ip: ctx.ip ?? undefined });
    return out;
  }),
});
