// Guards that keep the access rules from drifting, read from the API's own router at test time:
//  1. a procedure anyone may call without signing in is on a short, reviewed list;
//  2. every procedure a non-admin may call that takes the id of an app, deployment, job, worker,
//     database, backup, workflow, token or provider looks that object up through an access check
//     (requireSite, ownedSite, jobFor, ...), so nobody acts on another team's object by guessing its id;
//  3. every mutation that is not public is at least "signed in" (no mutation forgets its middleware).
// No database is used.   cd apps/api && npx tsx ../../tests/local/checks/hardeningguard.ts
async function main() {
  const root = process.cwd();
  process.env.DATABASE_URL ||= "postgres://nobody:nothing@127.0.0.1:1/none";
  process.env.DESKTOP_MODE = "true";
  let failed = 0;
  const pass = (ok: unknown, label: string, extra = "") => {
    if (!ok) failed++;
    console.log((ok ? "PASS  " : "FAIL  ") + label + (extra ? "  | " + extra : ""));
  };
  const queues = await import(root + "/src/queues");
  for (const q of Object.values(queues) as any[]) q?.on?.("error", () => {});
  const { appRouter } = await import(root + "/src/trpc");
  const t = await import(root + "/src/trpc/trpc");
  const signedIn = (t.protectedProcedure as any)._def.middlewares.find((m: any) => !m._type);
  const adminOnly = (t.adminProcedure as any)._def.middlewares.filter((m: any) => !m._type).find((m: any) => m !== signedIn);
  const procs = Object.entries((appRouter as any)._def.procedures as Record<string, any>).sort(([a], [b]) => a.localeCompare(b));
  const kindOf = (p: any) => {
    const mws = p._def.middlewares.filter((m: any) => !m._type);
    return mws.includes(adminOnly) ? "admin" : mws.includes(signedIn) ? "signed-in" : "public";
  };
  const inputKeys = (p: any): string[] => {
    const keys: string[] = [];
    for (const s of p._def.inputs ?? []) {
      let z: any = s;
      while (z?._def?.innerType || z?._def?.schema) z = z._def.innerType ?? z._def.schema;
      if (typeof z?._def?.shape === "function") keys.push(...Object.keys(z._def.shape()));
    }
    return keys;
  };

  // 1. public procedures
  // auth.logout ends only the session of the token it is called with.
  const PUBLIC_OK = ["auth.logout", "auth.login", "auth.loginCode", "auth.setupStart", "auth.setupConfirm", "team.invitation", "team.accept", "team.requestAccess"];
  const publics = procs.filter(([, p]) => kindOf(p) === "public").map(([n]) => n);
  pass(publics.every((n) => PUBLIC_OK.includes(n)), `only the reviewed procedures need no sign-in (${publics.length}: ${publics.join(", ")})`, publics.filter((n) => !PUBLIC_OK.includes(n)).join(", ") ? `NEW PUBLIC: ${publics.filter((n) => !PUBLIC_OK.includes(n)).join(", ")}. Review it, then add it to PUBLIC_OK here` : "");
  pass(PUBLIC_OK.every((n) => publics.includes(n)), "and every one of them still exists and is still public");

  // 2. object ids reached through an access check
  const ID_KEYS = /^(id|siteId|deploymentId|jobId|runId|workerId|backupId|tokenId|providerId|gitProviderId|target|destinationIds)$/;
  // The source is read after tsx compiled it (minified, imports renamed), hence the loose spacing.
  const CHECKS = /\b(ownedSite|requireSite|visibleSite|visibleSites|jobFor|workerFor|requireDb|visibleRows|requireTarget|requireTargetKey|seesRow|visibleSiteIds|ownDomain|owned|providerWithToken|tokenFor|rootFor)\)?\(|(apiTokens|gitProviders|automations)\.userId\s*,\s*ctx\.user!?\.sub|userId\s*!==\s*ctx\.user!?\.sub/;
  // Reviewed by hand: these take an id but the id is checked another way (said why).
  const REVIEWED: Record<string, string> = {
    "workers.logs": "requireSite on siteId, then the container's own dbbkp.site label must match",
    "system.fit": "requireSite when a siteId is given",
    "security.listFileSnapshots": "needs audit.view, which no team role has (admins, and accounts from the old role tables that were given it)",
  };
  const unchecked: string[] = [];
  for (const [name, p] of procs) {
    if (kindOf(p) === "admin") continue;
    const ids = inputKeys(p).filter((k) => ID_KEYS.test(k));
    if (!ids.length) continue;
    const src = String(p._def.resolver ?? "");
    if (CHECKS.test(src) || REVIEWED[name]) continue;
    unchecked.push(`${name}(${ids.join(",")})`);
  }
  pass(unchecked.length === 0, "every procedure open to members that takes an object's id checks access to THAT object", unchecked.length ? `NO ACCESS CHECK SEEN: ${unchecked.join(", ")}` : "");

  // 3. mutations
  const loose = procs.filter(([n, p]) => p._def.mutation && kindOf(p) === "public" && !PUBLIC_OK.includes(n)).map(([n]) => n);
  pass(loose.length === 0, "no mutation is public outside the list", loose.join(", "));
  const counts = { public: 0, "signed-in": 0, admin: 0 } as Record<string, number>;
  for (const [, p] of procs) counts[kindOf(p)]++;
  console.log(`      ${procs.length} procedures: public ${counts.public}, signed in ${counts["signed-in"]}, admin ${counts.admin}`);

  console.log(failed ? `${failed} FAILED` : "the access guard holds");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => {
  console.error("CRASH", e);
  process.exit(1);
});
