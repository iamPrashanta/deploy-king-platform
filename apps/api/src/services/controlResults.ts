import { AsyncLocalStorage } from "node:async_hooks";
import { controlConfig, reportResult } from "./serverControl";

/**
 * Server control: tell the control server how each approved action went, once, like the desktop app
 * does (POST /v1/events/:nonce/result). Without it the admin portal shows "Approved, no report yet".
 *
 *  - A request that passed the gate runs inside a small context with its ticket's nonce.
 *  - When the request queued a deployment (enqueueDeploy), the nonce travels in the job's data and the
 *    deployment is watched here until it is live or failed: that is the result, with its duration.
 *  - Any other request: its own answer is the result (2xx/3xx ok, otherwise failed).
 *
 * Best effort: a report never holds up or fails the action. Watched deployments live in memory; an
 * API restart in the middle of a build loses that one report (the portal then shows no report).
 */
interface RequestTicket {
  nonce: string;
  startedAt: number;
  deployments: string[];
}
const als = new AsyncLocalStorage<RequestTicket>();

/** Runs the rest of the request with its ticket, and reports when the answer has gone out. */
export function withTicketResult(nonce: string, res: { on(event: "finish", cb: () => void): unknown; statusCode: number }, next: () => void) {
  const ctx: RequestTicket = { nonce, startedAt: Date.now(), deployments: [] };
  res.on("finish", () => {
    if (ctx.deployments.length > 0) return; // the deployment's end is the result
    const ok = res.statusCode < 400;
    void send(nonce, { status: ok ? "ok" : "failed", durationMs: Date.now() - ctx.startedAt, ...(ok ? {} : { errorCode: `http_${res.statusCode}` }) });
  });
  als.run(ctx, next);
}

/** For a WebSocket action (a terminal): approved means done. */
export function reportApprovedNow(nonce: string) {
  void send(nonce, { status: "ok", durationMs: 0 });
}

/**
 * Called by enqueueDeploy: the nonce of the request that queued this deployment (for the job's data),
 * and the deployment is watched until it ends. Null outside a server-control request.
 */
export function noteDeployment(deploymentId: string): string | null {
  const ctx = als.getStore();
  if (!ctx) return null;
  // One ticket, one report: a request that queues several deployments reports on the first.
  if (ctx.deployments.length === 0) watched.set(deploymentId, { nonce: ctx.nonce, since: Date.now() });
  ctx.deployments.push(deploymentId);
  ensureTimer();
  return ctx.nonce;
}

// ─── Watching deployments ────────────────────────────────────────────────────
type DeploymentState = { id: string; status: string; durationMs: number | null; error: string | null };
const watched = new Map<string, { nonce: string; since: number }>();
const GIVE_UP_MS = 3 * 3_600_000;
let timer: NodeJS.Timeout | null = null;

let readStates = async (ids: string[]): Promise<DeploymentState[]> => {
  const { db, deployments } = await import("@dbbkp/db");
  const { inArray } = await import("drizzle-orm");
  return db.select({ id: deployments.id, status: deployments.status, durationMs: deployments.durationMs, error: deployments.error }).from(deployments).where(inArray(deployments.id, ids));
};
let sender = async (nonce: string, result: { status: "ok" | "failed" | "cancelled"; durationMs?: number; errorCode?: string }): Promise<boolean> => {
  const cfg = controlConfig();
  if ("error" in cfg) return false;
  return reportResult(cfg, nonce, result);
};

async function send(nonce: string, result: { status: "ok" | "failed" | "cancelled"; durationMs?: number; errorCode?: string }) {
  try {
    if (!(await sender(nonce, result))) console.warn(`[ServerControl] reporting a result to the control server did not work (${result.status}); the portal shows no report for it.`);
  } catch {}
}

/** Errors are free text; the portal wants a short code. */
function errorCode(error: string | null): string {
  const e = (error ?? "").toLowerCase();
  if (/timed? ?out/.test(e)) return "timeout";
  if (/build/.test(e)) return "build_failed";
  if (/health|did not start|start/.test(e)) return "start_failed";
  return "deploy_failed";
}

export async function checkWatched(now = Date.now()): Promise<number> {
  if (watched.size === 0) return 0;
  let done = 0;
  const states = await readStates([...watched.keys()]).catch(() => [] as DeploymentState[]);
  for (const d of states) {
    const w = watched.get(d.id);
    if (!w) continue;
    const ended = d.status === "active" || d.status === "superseded" || d.status === "failed" || d.status === "cancelled";
    if (!ended) continue;
    watched.delete(d.id);
    done++;
    const status = d.status === "failed" ? "failed" : d.status === "cancelled" ? "cancelled" : "ok";
    await send(w.nonce, { status, durationMs: d.durationMs ?? now - w.since, ...(status === "failed" ? { errorCode: errorCode(d.error) } : {}) });
  }
  // A deployment row that is gone (the app was deleted) or one that never ends: stop watching it.
  for (const [id, w] of watched) {
    const gone = !states.some((d) => d.id === id) && states.length > 0;
    if (gone || now - w.since > GIVE_UP_MS) {
      watched.delete(id);
      await send(w.nonce, { status: "cancelled", durationMs: now - w.since, errorCode: gone ? "deployment_gone" : "no_end_seen" });
    }
  }
  if (watched.size === 0 && timer) {
    clearInterval(timer);
    timer = null;
  }
  return done;
}

function ensureTimer() {
  if (timer) return;
  timer = setInterval(() => void checkWatched(), 5_000);
  timer.unref?.();
}

/** For tests. */
export function setControlResultsForTests(o: { readStates?: typeof readStates; sender?: typeof sender }) {
  if (o.readStates) readStates = o.readStates;
  if (o.sender) sender = o.sender;
}
export const watchedCount = () => watched.size;
