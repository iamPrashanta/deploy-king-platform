import { runDueChecks, writeRoutes } from "@dbbkp/domains";

/**
 * Custom domains: about once a minute, look up the domains whose next check is due (the delay grows
 * while a domain waits for DNS, see nextCheckDelay), then bring the proxy's routes file in step with
 * the database. That also covers apps that were deployed, stopped or deleted since the last run.
 * DOMAIN_CHECKS=false turns it off.
 */
const EVERY_MS = Math.max(15_000, Number(process.env.DOMAIN_CHECK_INTERVAL_MS || 60_000));
let running = false;

async function tick() {
  if (running) return;
  running = true;
  try {
    const r = await runDueChecks();
    const w = await writeRoutes();
    if (r.checked || w.written) console.log(`[Domains] ${r.checked} checked${w.written ? ", routes file updated" : ""}`);
  } catch (err: any) {
    console.error("[Domains] check failed:", err?.message ?? err);
  } finally {
    running = false;
  }
}

if (process.env.DOMAIN_CHECKS !== "false") {
  setTimeout(tick, 5_000).unref();
  setInterval(tick, EVERY_MS).unref();
  console.log("[Worker Node] Domain checks every", Math.round(EVERY_MS / 1000), "s");
}
