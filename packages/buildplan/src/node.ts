import { pickVersion } from "./constraint";
import type { BuildPlan, SiteBuildSettings } from "./types";
import { GENERATED_DOCKERFILE, findFiles, has, procfileWeb, read, readJson, sh, validPort } from "./util";

/** Node.js majors Deploy King can build with: the order of the "retry with another version" question. */
export const NODE_VERSIONS = ["24", "22", "20", "26", "18", "16"];
/** Supported majors, the preferred one first: Active LTS, then the next LTS, then maintenance. */
const NODE_PREFERRED = ["22", "24", "20", "26"];
const NODE_OLD = ["18", "16"];

export const STATIC_FRAMEWORKS = [
  "vite",
  "react-scripts",
  "@vue/cli-service",
  "astro",
  "gatsby",
  "parcel",
  "@angular/cli",
  "@angular/build",
  "@11ty/eleventy",
  "vitepress",
  "vuepress",
  "@docusaurus/core",
  "@sveltejs/adapter-static",
  "nuxt",
];

// Order matters: the first folder holding an index.html wins. Deeper ones (Angular's dist/<name>/browser) are searched after.
export const STATIC_OUTPUT_DIRS = ["dist", "build", "out", "public", "_site", ".output/public", "docs/.vitepress/dist", "storybook-static"];

/** A "start" script that runs a development server, which must never serve production traffic. */
const DEV_START = /^\s*(ng serve|vite(\s|$)|vite dev|react-scripts start|vue-cli-service serve|astro dev|gatsby develop|parcel(\s|$)|webpack serve|webpack-dev-server|next dev|nuxt dev|nuxi dev|svelte-kit dev|docusaurus start|vitepress dev|eleventy --serve)/;

export function readPackageJson(dir: string): any {
  if (!has(dir, "package.json")) return {};
  const pkg = readJson(dir, "package.json");
  if (pkg === null) throw new Error("package.json is not valid JSON");
  return pkg;
}

const depsOf = (pkg: any): Record<string, string> => ({ ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) });

/** The production start script: start:prod wins over start; a dev-server "start" (ng serve, vite) does not count. */
export function realStartScript(pkg: any): string | null {
  const s = pkg?.scripts || {};
  if (typeof s["start:prod"] === "string") return "start:prod";
  if (typeof s.start === "string" && !DEV_START.test(s.start)) return "start";
  return null;
}

/** Astro or SvelteKit with a server adapter, Angular with SSR: these need a Node server, not nginx. */
function serverOutput(dir: string, pkg: any): "astro-node" | "sveltekit-node" | "sveltekit-auto" | "angular-ssr" | "nuxt" | null {
  const d = depsOf(pkg);
  if (d.astro && d["@astrojs/node"]) return "astro-node";
  if (d["@sveltejs/kit"]) {
    if (d["@sveltejs/adapter-static"]) return null;
    if (d["@sveltejs/adapter-node"]) return "sveltekit-node";
    return "sveltekit-auto";
  }
  if (d["@angular/ssr"] && Object.keys(pkg?.scripts || {}).some((k) => /^serve:ssr/.test(k))) return "angular-ssr";
  if (d.nuxt && !/nux[ti] generate/.test(String(pkg?.scripts?.build ?? ""))) return "nuxt";
  return null;
}

/** True when the project builds to static files that nginx can serve, with nothing to run. */
export function isStaticNodeBuild(dir: string, startCommand: string | null | undefined): boolean {
  if (startCommand || procfileWeb(dir)) return false;
  const pkg = readPackageJson(dir);
  const scripts = pkg.scripts || {};
  if (realStartScript(pkg) || !scripts.build) return false;
  if (serverOutput(dir, pkg)) return false;
  return STATIC_FRAMEWORKS.some((name) => depsOf(pkg)[name]);
}

export function nodeVersionChoice(pkg: any, override?: string | null): { version: string; source: string; constraint?: string } {
  if (override && NODE_VERSIONS.includes(override)) return { version: override, source: "your choice" };
  const want = String(pkg?.engines?.node || "").trim();
  if (want) {
    const v = pickVersion([want], NODE_PREFERRED, NODE_OLD);
    if (v) return { version: v, source: `package.json engines asks for ${want}`, constraint: want };
    return { version: "22", source: `package.json engines asks for ${want}, which no supported version matches`, constraint: want };
  }
  return { version: "22", source: "default" };
}

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface NodeInstall {
  pm: PackageManager;
  manifests: string[];
  setup: string[];
  install: string;
  run: (script: string) => string;
}

/** How to install the dependencies: the lockfile decides the package manager. */
export function nodeInstall(dir: string): NodeInstall {
  const pkg = readJson(dir, "package.json") || {};
  const declared = String(pkg.packageManager || "").split("+")[0] ?? "";
  const npmrc = has(dir, ".npmrc") ? [".npmrc"] : [];
  if (has(dir, "pnpm-lock.yaml")) {
    // npm installs pnpm itself: corepack is not part of Node.js 25 and later.
    const lockV = read(dir, "pnpm-lock.yaml", 4096).match(/lockfileVersion:\s*'?(\d+)/)?.[1];
    const spec = /^pnpm@\d/.test(declared) ? declared : lockV === "5" ? "pnpm@7" : lockV === "6" ? "pnpm@8" : "pnpm@10";
    return {
      pm: "pnpm",
      manifests: ["package.json", "pnpm-lock.yaml", ...npmrc, ...(has(dir, "pnpm-workspace.yaml") ? ["pnpm-workspace.yaml"] : [])],
      setup: [`RUN npm install -g ${spec} --no-fund --no-audit`],
      install: "pnpm install --frozen-lockfile",
      run: (s) => `pnpm run ${s}`,
    };
  }
  if (has(dir, "yarn.lock")) {
    const berry = has(dir, ".yarnrc.yml");
    return {
      pm: "yarn",
      manifests: ["package.json", "yarn.lock", ...(berry ? [".yarnrc.yml"] : []), ...npmrc],
      // Berry (yarn 2+) ships its own release in .yarn/releases or comes through corepack.
      setup: berry
        ? [`RUN if command -v corepack >/dev/null 2>&1; then corepack enable; else npm install -g corepack --no-fund --no-audit && corepack enable; fi`]
        : [],
      install: berry ? "yarn install --immutable" : "yarn install --frozen-lockfile",
      run: (s) => `yarn run ${s}`,
    };
  }
  if (has(dir, "bun.lock") || has(dir, "bun.lockb")) {
    return {
      pm: "bun",
      manifests: ["package.json", ...(has(dir, "bun.lock") ? ["bun.lock"] : ["bun.lockb"]), ...npmrc],
      setup: [],
      install: "bun install --frozen-lockfile",
      run: (s) => `bun run ${s}`,
    };
  }
  const lock = has(dir, "package-lock.json") || has(dir, "npm-shrinkwrap.json");
  return {
    pm: "npm",
    manifests: ["package.json", ...(has(dir, "package-lock.json") ? ["package-lock.json"] : []), ...(has(dir, "npm-shrinkwrap.json") ? ["npm-shrinkwrap.json"] : []), ...npmrc],
    setup: [],
    install: lock ? "npm ci" : "npm install",
    run: (s) => `npm run ${s}`,
  };
}

/** The install, then the package managers' download caches removed: they double an image's size and are never used again. */
export const installAndClean = (install: string) => `RUN ${install} && (rm -rf "$HOME/.npm" "$HOME/.cache" "$HOME/.yarn/berry/cache" "$HOME/.local/share/pnpm/store" "$HOME/.bun/install/cache"; true)`;

/** Lines that put Node.js into a Debian-based stage of another language (PHP, Ruby) to build its front-end assets. */
export function nodeIntoStage(version: string): string[] {
  const img = `node:${version}-bookworm-slim`;
  return [
    `COPY --from=${img} /usr/local/bin/node /usr/local/bin/node`,
    `COPY --from=${img} /usr/local/lib/node_modules /usr/local/lib/node_modules`,
    `RUN ${sh(
      "ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx && " +
        "if [ -f /usr/local/lib/node_modules/corepack/dist/corepack.js ]; then ln -sf ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack; fi && node --version"
    )}`,
  ];
}

const NGINX_SPA_CONF =
  "server { listen 80; root /usr/share/nginx/html; index index.html; " +
  "location / { try_files $uri $uri/ $uri.html /index.html; } }";

/** Shell snippet that copies the first build folder holding an index.html to /out. */
export function collectStaticOutput(): string {
  return (
    `set -e; mkdir -p /out; for d in ${STATIC_OUTPUT_DIRS.join(" ")}; do ` +
    `if [ -f "$d/index.html" ]; then cp -a "$d"/. /out/; exit 0; fi; done; ` +
    // Angular 17+ writes dist/<project>/browser/index.html
    `f=$(find dist build out -maxdepth 3 -name index.html 2>/dev/null | awk '{ print length, $0 }' | sort -n | head -1 | cut -d' ' -f2-); ` +
    `if [ -n "$f" ]; then cp -a "$(dirname "$f")"/. /out/; exit 0; fi; ` +
    `echo "The build finished but no folder with an index.html was found (looked in: ${STATIC_OUTPUT_DIRS.join(", ")})"; exit 1`
  );
}

export function nodeFrameworkName(pkg: any): string | null {
  const d = depsOf(pkg);
  const list: Array<[string, string]> = [
    ["next", "Next.js"],
    ["nuxt", "Nuxt"],
    ["@react-router/dev", "React Router"],
    ["@remix-run/node", "Remix"],
    ["@remix-run/react", "Remix"],
    ["@sveltejs/kit", "SvelteKit"],
    ["astro", "Astro"],
    ["gatsby", "Gatsby"],
    ["@angular/core", "Angular"],
    ["@nestjs/core", "NestJS"],
    ["react-scripts", "Create React App"],
    ["@docusaurus/core", "Docusaurus"],
    ["vitepress", "VitePress"],
    ["@11ty/eleventy", "Eleventy"],
    ["fastify", "Fastify"],
    ["hono", "Hono"],
    ["koa", "Koa"],
    ["express", "Express"],
    ["vue", "Vue"],
    ["svelte", "Svelte"],
    ["react", "React"],
    ["vite", "Vite"],
  ];
  for (const [name, label] of list) if (d[name]) return label;
  return null;
}

/** Frameworks that run a server process (as opposed to producing static files). */
export const NODE_SERVER_FRAMEWORKS = new Set(["Next.js", "Nuxt", "Remix", "React Router", "SvelteKit", "NestJS", "Fastify", "Hono", "Koa", "Express"]);

/** True when package.json is a server of its own, not only a front-end build of another language's app. */
export function isNodeServer(dir: string): boolean {
  if (!has(dir, "package.json")) return false;
  const pkg = readJson(dir, "package.json") || {};
  if (isStaticNodeBuild(dir, null)) return false;
  const fw = nodeFrameworkName(pkg);
  if (fw && NODE_SERVER_FRAMEWORKS.has(fw)) return true;
  return !!realStartScript(pkg);
}

function nextStandalone(dir: string): boolean {
  const cfg = ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs"].map((f) => read(dir, f)).join("\n");
  return /output\s*:\s*["'`]standalone["'`]/.test(cfg);
}

function entryFile(dir: string, pkg: any, exts = ["js", "mjs", "cjs"]): string | null {
  const names = ["server", "index", "app", "main"];
  const candidates = [pkg?.main, ...names.flatMap((n) => exts.map((e) => `${n}.${e}`)), ...names.flatMap((n) => exts.map((e) => `src/${n}.${e}`))];
  return candidates.find((f) => typeof f === "string" && !f.includes("..") && has(dir, f)) ?? null;
}

/** Node.js and Bun servers, and front-end builds served by nginx. */
export function planNode(dir: string, site: SiteBuildSettings, notes: string[], runtime: "node" | "bun"): BuildPlan {
  const pkg = readPackageJson(dir);
  const scripts = pkg.scripts || {};
  const pm = nodeInstall(dir);
  const bun = runtime === "bun" || pm.pm === "bun";
  const choice = nodeVersionChoice(pkg, site.nodeVersion);
  const version = choice.version;
  const port = validPort(site.port) ?? 3000;
  const framework = nodeFrameworkName(pkg);
  const out = serverOutput(dir, pkg);
  const checks: NonNullable<BuildPlan["checks"]> = [];

  const build = site.buildCommand || (scripts.build ? pm.run("build") : null);
  const startScript = realStartScript(pkg);
  let start = site.startCommand || procfileWeb(dir);
  const prepare: string[] = [];
  if (!start) {
    if (out === "nuxt") start = "node .output/server/index.mjs";
    else if (out === "astro-node") start = "node ./dist/server/entry.mjs";
    else if (out === "sveltekit-node") start = "node build";
    else if (out === "sveltekit-auto") {
      // adapter-auto builds nothing runnable outside Vercel, Netlify and similar hosts: swap in adapter-node for the build.
      prepare.push(
        `${pm.pm === "bun" ? "bun add -d" : pm.pm === "pnpm" ? "pnpm add -D" : pm.pm === "yarn" ? "yarn add -D" : "npm install -D --no-save"} @sveltejs/adapter-node`,
        "for f in svelte.config.js svelte.config.ts svelte.config.mjs; do [ -f \"$f\" ] && sed -i 's#@sveltejs/adapter-auto#@sveltejs/adapter-node#g' \"$f\"; done; true"
      );
      start = "node build";
      checks.push({ id: "sveltekit-adapter", level: "info", title: "Built with the Node.js adapter", detail: "This SvelteKit app uses adapter-auto, which only works on some hosting services. The build uses @sveltejs/adapter-node instead. Your repository is not changed." });
    } else if (out === "angular-ssr") {
      const k = Object.keys(scripts).find((s) => /^serve:ssr/.test(s));
      start = k ? pm.run(k) : null;
    } else if (startScript) start = bun ? `bun run ${startScript}` : startScript === "start" ? (pm.pm === "npm" ? "npm start" : pm.run("start")) : pm.run(startScript);
    else {
      const entry = entryFile(dir, pkg, bun ? ["ts", "js", "tsx", "mjs"] : ["js", "mjs", "cjs"]);
      if (!entry) {
        throw new Error(
          'Could not work out how to start this app: package.json has no "start" script and no server.js or index.js was found. Set a start command in the build settings.'
        );
      }
      start = `${bun ? "bun run" : "node"} ${entry}`;
    }
  }
  if (!start) throw new Error("Could not work out how to start this app. Set a start command in the build settings.");

  const standalone = framework === "Next.js" && !site.startCommand && nextStandalone(dir) && !bun;
  notes.push(
    `${bun ? "Bun" : `Node.js ${version}`}, install: ${pm.install}${build ? `, build: ${build}` : ""}, start: ${standalone ? "node server.js (Next.js standalone output)" : start}`
  );

  const image = bun ? "oven/bun:1" : `node:${version}-alpine`;
  const user = bun ? "bun" : "node";
  const head = [
    `FROM ${image}${standalone ? " AS build" : ""}`,
    ...pm.setup,
    "WORKDIR /app",
    // /data: a folder the app may write to, for a volume added later (a new volume takes this folder's owner).
    `RUN mkdir -p /data && chown ${user}:${user} /app /data`,
    `USER ${user}`,
    `COPY --chown=${user}:${user} ${pm.manifests.join(" ")} ./`,
    // devDependencies are needed to build, so NODE_ENV=production is only set afterwards
    installAndClean(pm.install),
    `COPY --chown=${user}:${user} . .`,
    ...prepare.map((p) => `RUN ${sh(p)}`),
    // Next.js keeps a build cache in .next/cache that the running app never reads.
    ...(build ? [`RUN ${sh(framework === "Next.js" ? `${build} && rm -rf .next/cache` : build)}`] : []),
  ];
  const runEnv = ["ENV NODE_ENV=production", `ENV PORT=${port}`, "ENV HOST=0.0.0.0", "ENV HOSTNAME=0.0.0.0", `EXPOSE ${port}`];
  const dockerfile = standalone
    ? [
        ...head,
        "RUN mkdir -p public",
        "",
        `FROM node:${version}-alpine`,
        "WORKDIR /app",
        "COPY --from=build --chown=node:node /app/.next/standalone ./",
        "COPY --from=build --chown=node:node /app/.next/static ./.next/static",
        "COPY --from=build --chown=node:node /app/public ./public",
        "USER node",
        ...runEnv,
        'CMD ["node", "server.js"]',
        "",
      ]
    : [...head, ...runEnv, `CMD ${sh(start)}`, ""];

  return {
    runtime: bun ? "bun" : "node",
    port,
    dockerfilePath: GENERATED_DOCKERFILE,
    dockerfile: dockerfile.join("\n"),
    notes,
    ...(framework ? { framework } : {}),
    ...(checks.length ? { checks } : {}),
    ...(bun ? {} : { versions: { node: choice } }),
  };
}

export function planNodeStatic(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  const pkg = readPackageJson(dir);
  const choice = nodeVersionChoice(pkg, site.nodeVersion);
  const pm = nodeInstall(dir);
  const build = site.buildCommand || pm.run("build");
  const bun = pm.pm === "bun";
  notes.push(`Static front-end build (${bun ? "Bun" : `Node.js ${choice.version}`}): ${pm.install} && ${build}, served by nginx`);
  const framework = nodeFrameworkName(pkg);

  const dockerfile = [
    `FROM ${bun ? "oven/bun:1" : `node:${choice.version}-alpine`} AS build`,
    ...pm.setup,
    "WORKDIR /app",
    `COPY ${pm.manifests.join(" ")} ./`,
    `RUN ${pm.install}`,
    "COPY . .",
    `RUN ${sh(build)}`,
    `RUN ${sh(collectStaticOutput())}`,
    "",
    "FROM nginx:alpine",
    `RUN ${sh(`echo '${NGINX_SPA_CONF}' > /etc/nginx/conf.d/default.conf`)}`,
    "COPY --from=build /out /usr/share/nginx/html",
    "EXPOSE 80",
    "",
  ].join("\n");

  return {
    runtime: "node-static",
    port: 80,
    dockerfilePath: GENERATED_DOCKERFILE,
    dockerfile,
    notes,
    ...(framework ? { framework } : {}),
    ...(bun ? {} : { versions: { node: choice } }),
  };
}

/** Deno: deno.json tasks, or a main file run with every permission (the container is the sandbox). */
export function planDeno(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  const cfg = readJson(dir, "deno.json") || readJson(dir, "deno.jsonc") || {};
  const tasks = cfg.tasks || {};
  const port = validPort(site.port) ?? 8000;
  const build = site.buildCommand || (tasks.build ? "deno task build" : null);
  let start = site.startCommand || procfileWeb(dir) || (tasks.start ? "deno task start" : null);
  if (!start) {
    const entry = ["main.ts", "server.ts", "mod.ts", "index.ts", "src/main.ts", "main.js", "server.js"].find((f) => has(dir, f));
    if (!entry) throw new Error('Could not work out how to start this Deno app: deno.json has no "start" task and no main.ts was found. Set a start command.');
    start = `deno run -A ${entry}`;
  }
  const fresh = !!cfg.imports?.fresh || !!cfg.imports?.["$fresh/"] || has(dir, "fresh.gen.ts");
  notes.push(`Deno 2${build ? `, build: ${build}` : ""}, start: ${start}`);
  const lockOrPkg = has(dir, "deno.lock") || has(dir, "package.json");
  const dockerfile = [
    "FROM denoland/deno:2",
    "WORKDIR /app",
    "RUN chown deno:deno /app",
    "USER deno",
    "COPY --chown=deno:deno . .",
    ...(lockOrPkg ? ["RUN deno install"] : []),
    ...(build ? [`RUN ${sh(build)}`] : []),
    `ENV PORT=${port}`,
    "ENV HOST=0.0.0.0",
    `EXPOSE ${port}`,
    `CMD ${sh(start)}`,
    "",
  ].join("\n");
  return { runtime: "deno", port, dockerfilePath: GENERATED_DOCKERFILE, dockerfile, notes, framework: fresh ? "Fresh" : "Deno" };
}

export function denoProject(dir: string): boolean {
  return has(dir, "deno.json") || has(dir, "deno.jsonc");
}

/** Bun is the runtime when bun.lock is the only lockfile, or package.json names bun as its package manager. */
export function bunProject(dir: string): boolean {
  if (!has(dir, "package.json")) return false;
  if (["pnpm-lock.yaml", "yarn.lock", "package-lock.json"].some((f) => has(dir, f))) return false;
  const pkg = readJson(dir, "package.json") || {};
  return has(dir, "bun.lock") || has(dir, "bun.lockb") || /^bun@/.test(String(pkg.packageManager || ""));
}

/** Folders with a package.json below the app, for the monorepo check (kept small: names only). */
export const nestedPackages = (dir: string) => findFiles(dir, (n) => n === "package.json", 2).filter((p) => p !== "package.json");
