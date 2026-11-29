import { bunProject, denoProject, isNodeServer, isStaticNodeBuild, nodeFrameworkName } from "./node";
import { dotnetProject, goFrameworkName, isJavaProject, javaFrameworkName, rubyFrameworkName, rustFrameworkName } from "./others";
import { phpFrameworkName } from "./php";
import { isPythonProject, pythonFrameworkName } from "./python";
import type { Runtime } from "./types";
import { STATIC_OUTPUT_DIRS } from "./node";
import { has, readJson } from "./util";

export interface Detection {
  runtime: Runtime;
  framework: string | null;
  /** Why this runtime was chosen, in words, for the deploy log and the check. */
  reason: string;
}

/**
 * What kind of project a folder is. THE ONE PLACE that decides it; the check, the deploy and the
 * assistant all call this.
 *
 * The order, and why:
 *  1. A Dockerfile. The repository says itself how to build it.
 *  2. A server framework of a language other than JavaScript (Laravel, Symfony, WordPress, Rails,
 *     Django, Flask, FastAPI, Spring Boot, ASP.NET Core) and the compiled languages (Go, Rust).
 *     Such projects often have a package.json too, but only to build their CSS and JavaScript with
 *     Vite, Mix or Webpack: the server is the PHP, Ruby or Python app, so its manifest wins.
 *  3. A Node.js server: a server framework (Next.js, Nuxt, Express, NestJS, ...) or a real "start"
 *     script. Bun when bun.lock is the only lockfile.
 *  4. Deno (deno.json) without a Node.js server.
 *  5. PHP files (composer.json, index.php) beside a front-end build: the build is for the PHP app.
 *     Otherwise a front-end build (Vite, Astro, Angular, ...): built, then served as files by nginx.
 *  6. Generic manifests without a known framework: Python, then composer.json or index.php, then a
 *     Gemfile, then a package.json that has neither a build nor a start (a plain Node.js script).
 *     Rack apps (Gemfile + config.ru) count as a framework in 2.
 *  7. Plain HTML: an index.html in the folder or in a usual output folder.
 */
export function detectProject(dir: string): Detection | null {
  if (has(dir, "Dockerfile")) return { runtime: "docker", framework: null, reason: "the repository has a Dockerfile" };

  const php = phpFrameworkName(dir);
  if (php) return { runtime: "php", framework: php, reason: `${php} project${has(dir, "package.json") ? " (package.json only builds its front-end assets)" : ""}` };
  const ruby = has(dir, "Gemfile") ? rubyFrameworkName(dir) : null;
  if (ruby) return { runtime: "ruby", framework: ruby, reason: `${ruby} project (Gemfile)` };
  const py = isPythonProject(dir) || has(dir, "manage.py") ? pythonFrameworkName(dir) : null;
  if (py) return { runtime: "python", framework: py, reason: `${py} project` };
  if (isJavaProject(dir)) return { runtime: "java", framework: javaFrameworkName(dir), reason: has(dir, "pom.xml") ? "pom.xml (Maven)" : "build.gradle (Gradle)" };
  if (dotnetProject(dir)) return { runtime: "dotnet", framework: "ASP.NET Core", reason: ".NET project file" };
  if (has(dir, "go.mod")) return { runtime: "go", framework: goFrameworkName(dir), reason: "go.mod" };
  if (has(dir, "Cargo.toml")) return { runtime: "rust", framework: rustFrameworkName(dir), reason: "Cargo.toml" };

  if (has(dir, "package.json")) {
    const fw = nodeFrameworkName(readJson(dir, "package.json"));
    if (isNodeServer(dir)) return { runtime: bunProject(dir) ? "bun" : "node", framework: fw, reason: fw ? `${fw} server` : 'package.json with a "start" script' };
    // PHP files beside a front-end build: the build is for the PHP app's assets.
    if (has(dir, "composer.json") || has(dir, "index.php") || has(dir, "public", "index.php")) return { runtime: "php", framework: null, reason: "PHP files (package.json only builds front-end assets)" };
    if (!denoProject(dir) && isStaticNodeBuild(dir, null)) return { runtime: "node-static", framework: fw, reason: `${fw ?? "front-end"} build, served as files` };
  }
  if (denoProject(dir)) return { runtime: "deno", framework: null, reason: "deno.json" };

  if (isPythonProject(dir)) return { runtime: "python", framework: null, reason: "Python dependencies" };
  if (has(dir, "composer.json") || has(dir, "index.php") || has(dir, "public", "index.php")) return { runtime: "php", framework: null, reason: "PHP files" };
  if (has(dir, "Gemfile")) return { runtime: "ruby", framework: rubyFrameworkName(dir), reason: "Gemfile" };
  if (has(dir, "package.json")) return { runtime: bunProject(dir) ? "bun" : "node", framework: null, reason: "package.json" };
  if (has(dir, "index.html") || STATIC_OUTPUT_DIRS.some((d) => has(dir, d, "index.html"))) return { runtime: "static", framework: "Static HTML", reason: "index.html" };
  return null;
}

export function detectRuntime(dir: string): Runtime | null {
  return detectProject(dir)?.runtime ?? null;
}
