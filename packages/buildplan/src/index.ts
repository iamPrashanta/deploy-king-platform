import fs from "fs";
import path from "path";
import crypto from "crypto";
import { detectProject } from "./detect";
import { bunProject, isStaticNodeBuild, planDeno, planNode, planNodeStatic, STATIC_OUTPUT_DIRS } from "./node";
import { planDotnet, planGo, planJava, planRuby, planRust } from "./others";
import { planPhp } from "./php";
import { planPython } from "./python";
import type { BuildPlan, Runtime, SiteBuildSettings } from "./types";
import { GENERATED_DOCKERFILE, RUNTIME_LABEL, has, read, sh, validPort } from "./util";

/**
 * Build planning.
 *
 * Every site, whatever it is written in, is turned into a container image and
 * run from that image. If the repository ships its own Dockerfile we use it;
 * otherwise we inspect the source and generate one. This is what lets a single
 * deploy path serve "any type of website".
 *
 * The project check (analyze.ts) and the deploy (apps/worker) both call createBuildPlan, so what the
 * check shows (runtime, versions, port, Dockerfile) is exactly what the deploy builds.
 */

/** What the user can pick in "Build as". The panel's list and the API's input checks follow this. */
export const BUILD_TYPES: Array<{ value: string; label: string }> = [
  { value: "auto", label: "Detect automatically" },
  { value: "node", label: "Node.js" },
  { value: "bun", label: "Bun" },
  { value: "deno", label: "Deno" },
  { value: "static", label: "Static files" },
  { value: "python", label: "Python" },
  { value: "php", label: "PHP" },
  { value: "ruby", label: "Ruby" },
  { value: "go", label: "Go" },
  { value: "rust", label: "Rust" },
  { value: "java", label: "Java" },
  { value: "dotnet", label: ".NET" },
  { value: "docker", label: "Dockerfile in the repo" },
];
/** Values the API accepts for a site's build type (everything in BUILD_TYPES, plus "image" for apps from an image). */
export const SITE_TYPES = ["image", ...BUILD_TYPES.map((b) => b.value)] as [string, ...string[]];


const NGINX_STATIC_CONF =
  "server { listen 80; root /usr/share/nginx/html; index index.html index.htm; " +
  "location / { try_files $uri $uri/ $uri.html =404; } }";

function planStatic(dir: string, notes: string[]): BuildPlan {
  let root = ".";
  if (!has(dir, "index.html")) {
    const sub = STATIC_OUTPUT_DIRS.find((d) => has(dir, d, "index.html"));
    if (!sub) throw new Error("Static site has no index.html (looked in the project root and common output folders).");
    root = sub;
  }
  notes.push(`Static site served by nginx from ${root === "." ? "the project root" : root + "/"}`);

  const dockerfile = [
    "FROM nginx:alpine",
    `RUN ${sh(`echo '${NGINX_STATIC_CONF}' > /etc/nginx/conf.d/default.conf`)}`,
    `COPY ${root === "." ? "." : root + "/"} /usr/share/nginx/html/`,
    `RUN rm -rf /usr/share/nginx/html/${GENERATED_DOCKERFILE} /usr/share/nginx/html/.dbbkp /usr/share/nginx/html/Dockerfile`,
    "EXPOSE 80",
    "",
  ].join("\n");

  return { runtime: "static", port: 80, dockerfilePath: GENERATED_DOCKERFILE, dockerfile, notes, framework: "Static HTML" };
}

/** Last EXPOSE of the Dockerfile's final stage, which is the port the image serves on. */
export function exposedPort(dockerfileText: string): number | null {
  const lines = dockerfileText.split(/\r?\n/);
  let lastFrom = 0;
  lines.forEach((l, i) => {
    if (/^\s*FROM\s/i.test(l)) lastFrom = i;
  });
  let port: number | null = null;
  for (const l of lines.slice(lastFrom)) {
    const m = l.match(/^\s*EXPOSE\s+(\d{1,5})/i);
    if (m) port = Number(m[1]);
  }
  return port;
}

function planDocker(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  if (!has(dir, "Dockerfile")) throw new Error("No Dockerfile found in the project root for a Docker deployment.");
  const exposed = exposedPort(read(dir, "Dockerfile"));
  // EXPOSE wins: the Dockerfile is the source of truth, and a wrong port is caught (and asked about) at the health check.
  const port = exposed ?? validPort(site.port) ?? 80;
  notes.push(
    `Using the repository's Dockerfile (serving on port ${port}${exposed ? ", taken from EXPOSE" : validPort(site.port) ? ", set on the app" : ", no EXPOSE so assuming 80"})`
  );
  return { runtime: "docker", port, dockerfilePath: "Dockerfile", dockerfile: null, notes };
}

const NEEDS: Partial<Record<Runtime, [string[], string]>> = {
  node: [["package.json"], "a package.json"],
  bun: [["package.json"], "a package.json"],
  deno: [["deno.json", "deno.jsonc", "main.ts", "server.ts"], "a deno.json"],
  go: [["go.mod"], "a go.mod"],
  rust: [["Cargo.toml"], "a Cargo.toml"],
  java: [["pom.xml", "build.gradle", "build.gradle.kts"], "a pom.xml or build.gradle"],
  ruby: [["Gemfile"], "a Gemfile"],
};

/**
 * Decides how to build a site. `type` is what the user picked; "auto" (the
 * default) means work it out from the files that are actually there.
 */
export function createBuildPlan(dir: string, site: SiteBuildSettings): BuildPlan {
  const notes: string[] = [];
  let runtime: string | null = site.type;

  if (!runtime || runtime === "auto") {
    const found = detectProject(dir);
    if (!found) {
      throw new Error(
        "Could not detect what kind of project this is. Expected one of: Dockerfile, package.json, composer.json or index.php, requirements.txt or pyproject.toml, Gemfile, go.mod, Cargo.toml, pom.xml or build.gradle, a .csproj, deno.json, or index.html."
      );
    }
    runtime = found.runtime;
    notes.push(`Detected: ${found.framework && found.framework !== "Static HTML" ? `${found.framework}, ` : ""}${RUNTIME_LABEL[runtime] ?? runtime} (${found.reason})`);
  } else if ((runtime === "node" || runtime === "bun") && has(dir, "package.json") && isStaticNodeBuild(dir, site.startCommand)) {
    // A Vite/CRA/Astro-style project picked as "Node.js" has nothing to `npm start`; build and serve it instead.
    runtime = "node-static";
    notes.push('No "start" script but a front-end build was found: building static files and serving them with nginx');
  }

  const need = NEEDS[runtime as Runtime];
  if (need && !need[0].some((f) => has(dir, f))) throw new Error(`A ${RUNTIME_LABEL[runtime] ?? runtime} app needs ${need[1]} in the project folder.`);

  let plan: BuildPlan;
  switch (runtime) {
    case "docker":
      plan = planDocker(dir, site, notes);
      break;
    case "node":
      plan = planNode(dir, site, notes, bunProject(dir) ? "bun" : "node");
      break;
    case "bun":
      plan = planNode(dir, site, notes, "bun");
      break;
    case "node-static":
      plan = planNodeStatic(dir, site, notes);
      break;
    case "deno":
      plan = planDeno(dir, site, notes);
      break;
    case "python":
      plan = planPython(dir, site, notes);
      break;
    case "php":
      plan = planPhp(dir, site, notes);
      break;
    case "ruby":
      plan = planRuby(dir, site, notes);
      break;
    case "go":
      plan = planGo(dir, site, notes);
      break;
    case "rust":
      plan = planRust(dir, site, notes);
      break;
    case "java":
      plan = planJava(dir, site, notes);
      break;
    case "dotnet":
      plan = planDotnet(dir, site, notes);
      break;
    case "static":
      plan = planStatic(dir, notes);
      break;
    default:
      throw new Error(`Unsupported runtime: ${runtime}`);
  }
  return plan;
}

/** A random secret in the format a framework expects: 64 hex characters, or Laravel's "base64:" + 32 bytes. */
export function generateSecret(kind: "hex" | "laravel" = "hex"): string {
  const bytes = crypto.randomBytes(32);
  return kind === "laravel" ? `base64:${bytes.toString("base64")}` : bytes.toString("hex");
}

// ─── Git helpers ─────────────────────────────────────────────────────────────

/**
 * Extra `git` arguments that authenticate an HTTPS clone with a token, without
 * putting the token in the URL (where it would end up in logs, error messages
 * and .git/config). The header is scoped to the repository's host, so it is
 * never sent anywhere else.
 */
export function gitAuthArgs(repoUrl: string, token?: string | null): string[] {
  if (!token) return [];
  let origin: string;
  try {
    const u = new URL(repoUrl);
    if (u.protocol !== "https:") return [];
    origin = `${u.protocol}//${u.host}/`;
  } catch {
    return [];
  }
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return ["-c", `http.${origin}.extraheader=AUTHORIZATION: basic ${basic}`];
}

/** Removes a token (and its base64 form) from text before it is logged or returned. */
export function redactToken(text: string, token?: string | null): string {
  if (!token) return text;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return text.split(token).join("***").split(basic).join("***");
}

/** Lowercase, dash-separated name usable as a subdomain label. */
export function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/\.git$/, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "app"
  );
}

// ─── Root directory (monorepos) ───────────────────────────────────────────────
/**
 * Cleans a "root directory" setting: a folder inside the repository to build from.
 * Returns null for the repository root. Throws when the value could leave the repository.
 */
export function normalizeRootDirectory(input: string | null | undefined): string | null {
  const raw = String(input ?? "").trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+|\/+$/g, "");
  if (!raw || raw === ".") return null;
  if (raw.length > 255) throw new Error("The root directory is too long");
  const parts = raw.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) throw new Error("The root directory must be a folder inside the repository, like apps/web");
  if (!/^[A-Za-z0-9._@ +-]+(\/[A-Za-z0-9._@ +-]+)*$/.test(raw)) throw new Error("The root directory has characters that are not allowed");
  return raw;
}

/** The folder to build: the repository, or the root directory inside it. Throws when that folder is missing. */
export function resolveBuildRoot(repoDir: string, rootDirectory: string | null | undefined): string {
  const rel = normalizeRootDirectory(rootDirectory);
  if (!rel) return repoDir;
  const full = path.resolve(repoDir, rel);
  if (!full.startsWith(path.resolve(repoDir) + path.sep)) throw new Error("The root directory must be inside the repository");
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(full);
  } catch {}
  if (!stat || !stat.isDirectory()) throw new Error(`There is no folder "${rel}" in this repository`);
  return full;
}

const APP_MARKERS = ["package.json", "Dockerfile", "requirements.txt", "pyproject.toml", "go.mod", "composer.json", "Gemfile", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts", "deno.json", "index.html"];
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "vendor", "docs", "test", "tests", "scripts"]);

/** Folders that look like apps of their own, for choosing a root directory in a multi-app repository. */
export function appFolders(repoDir: string): string[] {
  const out: string[] = [];
  const dirs = (d: string) => {
    try {
      return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)).map((e) => e.name);
    } catch {
      return [];
    }
  };
  const isApp = (d: string) => APP_MARKERS.some((m) => fs.existsSync(path.join(d, m)));
  for (const a of dirs(repoDir)) {
    const full = path.join(repoDir, a);
    if (isApp(full)) out.push(a);
    // one level further for the usual grouping folders (apps/web, services/api, packages/site)
    for (const b of dirs(full)) if (isApp(path.join(full, b))) out.push(`${a}/${b}`);
    if (out.length >= 40) break;
  }
  return out.sort((x, y) => x.split("/").length - y.split("/").length || x.localeCompare(y)).slice(0, 40);
}

// ─── Build-time variables ─────────────────────────────────────────────────────
/**
 * Makes build-time variables visible to every stage of a generated Dockerfile.
 * Frameworks such as Next.js and Vite read NEXT_PUBLIC_* / VITE_* while building, not when starting.
 */
export function withBuildArgs(dockerfile: string, keys: string[]): string {
  const safe = keys.filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
  if (!safe.length) return dockerfile;
  const block = safe.map((k) => `ARG ${k}\nENV ${k}=$${k}`).join("\n");
  return dockerfile
    .split("\n")
    .map((line) => (/^\s*FROM\s/i.test(line) ? `${line}\n${block}` : line))
    .join("\n");
}

export * from "./analyze";
export * from "./types";
export * from "./constraint";
export * from "./explain";
export { detectProject, detectRuntime, type Detection } from "./detect";
export { NODE_VERSIONS } from "./node";
export { PHP_VERSIONS, PHP_SUPPORTED, resolvePhpVersion, isExplicitPhp, laravelFacts } from "./php";
export { GENERATED_DOCKERFILE, GENERATED_DIR, RUNTIME_LABEL } from "./util";
