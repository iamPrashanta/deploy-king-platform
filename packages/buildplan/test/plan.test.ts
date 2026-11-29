import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  analyzeProject,
  BUILD_TYPES,
  createBuildPlan,
  detectProject,
  explainFailure,
  generateSecret,
  pickVersion,
  resolveBuildRoot,
  resolvePhpVersion,
  RUNTIME_LABEL,
  satisfies,
} from "../src/index";

/** A project folder made of the given files (path → contents; objects are written as JSON). */
function fixture(files: Record<string, string | object>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-fixture-"));
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  }
  return dir;
}

const auto = { type: "auto" };

// ─── Version constraints ─────────────────────────────────────────────────────

test("composer and engines constraints", () => {
  assert.ok(satisfies("8.3", "^8.3"));
  assert.ok(!satisfies("8.2", "^8.3"));
  assert.ok(satisfies("8.4", "^8.3"));
  assert.ok(!satisfies("9.0", "^8.3"));
  assert.ok(satisfies("8.2", "~8.2.0"));
  assert.ok(!satisfies("8.3", "~8.2.0"));
  assert.ok(satisfies("8.3", ">=8.1 <8.4"));
  assert.ok(!satisfies("8.4", ">=8.1 <8.4"));
  assert.ok(satisfies("7.4", "^7.3|^8.0"));
  assert.ok(satisfies("8.2", "^7.3 || ^8.0"));
  assert.ok(satisfies("8.3", "8.3.*"));
  assert.ok(satisfies("8.3", "8.1 - 8.3"));
  assert.ok(!satisfies("8.4", "8.1 - 8.3"));
  assert.ok(satisfies("3.12", ">=3.10,<3.13"));
  assert.ok(satisfies("22", ">=18"));
  assert.equal(pickVersion(["^8.1"], ["8.2", "8.3", "8.4"]), "8.2");
  assert.equal(pickVersion(["^9"], ["8.2", "8.3"]), null);
});

// ─── Laravel ─────────────────────────────────────────────────────────────────

const laravelFiles = (extra: Record<string, string | object> = {}) => ({
  artisan: "#!/usr/bin/env php\n",
  "composer.json": { require: { php: "^8.3", "laravel/framework": "^13.0" } },
  "package.json": { private: true, type: "module", scripts: { build: "vite build", dev: "vite" }, devDependencies: { vite: "^8.0.0", "laravel-vite-plugin": "^3.1" } },
  "vite.config.js": "export default {}",
  "public/index.php": "<?php",
  "routes/console.php": "<?php\nuse Illuminate\\Support\\Facades\\Artisan;\nArtisan::command('inspire', fn () => 1);\n",
  ".env.example": [
    "APP_NAME=Laravel", "APP_ENV=local", "APP_KEY=", "APP_DEBUG=true", "APP_URL=http://localhost:8000",
    "LOG_CHANNEL=stack", "DB_CONNECTION=sqlite", "# DB_HOST=127.0.0.1", "SESSION_DRIVER=database", "SESSION_DOMAIN=null",
    "QUEUE_CONNECTION=database", "CACHE_STORE=database", "REDIS_CLIENT=phpredis", "REDIS_HOST=127.0.0.1", "REDIS_PASSWORD=null",
    "MAIL_MAILER=log", "MAIL_HOST=127.0.0.1", "AWS_ACCESS_KEY_ID=", "AWS_SECRET_ACCESS_KEY=", "AWS_BUCKET=", 'VITE_APP_NAME="${APP_NAME}"',
  ].join("\n"),
  ...extra,
});

test("Laravel with a Vite package.json is Laravel, not a static build", () => {
  const dir = fixture(laravelFiles());
  const d = detectProject(dir);
  assert.equal(d?.runtime, "php");
  assert.equal(d?.framework, "Laravel");
  const r = analyzeProject(dir, auto);
  assert.equal(r.framework, "Laravel");
  assert.equal(r.runtime, "php");
  assert.equal(r.verdict, "ready", r.summary);
});

test("the check and the deploy build with the same PHP version and the same Dockerfile", () => {
  const dir = fixture(laravelFiles());
  const r = analyzeProject(dir, auto);
  const plan = createBuildPlan(dir, auto);
  assert.equal(r.plan?.dockerfile, plan.dockerfile);
  assert.match(plan.dockerfile!, /^FROM php:8\.3-apache AS base$/m);
  assert.equal(r.versions.php?.version, "8.3");
  assert.equal(plan.versions?.php?.version, "8.3");
});

test("PHP: lowest supported version, lockfile and platform setting count, an explicit choice wins but is flagged", () => {
  assert.equal(resolvePhpVersion(fixture({ "composer.json": { require: { php: "^8.1" } } })).version, "8.2");
  assert.equal(resolvePhpVersion(fixture({ "composer.json": { require: { php: ">=7.4" } } })).version, "8.2");
  assert.equal(resolvePhpVersion(fixture({ "composer.json": { require: { php: "^7.4" } } })).version, "7.4");
  const locked = fixture({ "composer.json": { require: { php: "^8.2" } }, "composer.lock": { packages: [{ name: "symfony/console", require: { php: ">=8.4" } }] } });
  const v = resolvePhpVersion(locked);
  assert.equal(v.version, "8.4");
  assert.match(v.source, /symfony\/console in composer\.lock/);
  assert.equal(resolvePhpVersion(fixture({ "composer.json": { require: { php: "^8.2" }, config: { platform: { php: "8.3.10" } } } })).version, "8.3");
  const picked = resolvePhpVersion(fixture({ "composer.json": { require: { php: "^8.3" } } }), "8.2");
  assert.equal(picked.version, "8.2");
  assert.equal(picked.needed, "8.3");
  const r = analyzeProject(fixture(laravelFiles()), { type: "auto", phpVersion: "8.2" });
  assert.equal(r.verdict, "not-deployable");
  assert.ok(r.checks.some((c) => c.id === "php-version" && c.level === "bad" && /PHP 8\.3/.test(c.detail ?? "")));
  assert.equal(resolvePhpVersion(fixture({ "composer.json": { require: { php: "^8.3" } } }), "8.4").needed, undefined);
});

test("Laravel: extensions, assets, runtime, storage volume, APP_KEY, APP_URL", () => {
  const dir = fixture(laravelFiles({ "composer.json": { require: { php: "^8.3", "laravel/framework": "^13.0", "ext-imagick": "*", "ext-mbstring": "*" } } }));
  const plan = createBuildPlan(dir, auto);
  const df = plan.dockerfile!;
  assert.match(df, /install-php-extensions bcmath exif gd imagick intl opcache pcntl pdo_mysql pdo_pgsql zip$/m);
  assert.doesNotMatch(df, /mbstring/);
  assert.doesNotMatch(df, /\bredis\b/);
  assert.match(df, /COPY --from=node:22-bookworm-slim/);
  assert.match(df, /npm run build && rm -rf node_modules/);
  assert.match(df, /APACHE_DOCUMENT_ROOT=\/var\/www\/html\/public/);
  assert.match(df, /APP_ENV=production APP_DEBUG=false LOG_CHANNEL=stderr/);
  assert.match(df, /composer install --no-dev/);
  assert.match(df, /^COPY composer\.json \.\/$/m, "no composer.lock to copy");
  assert.match(plan.files![".dbbkp/apache.conf"]!, /SetEnvIf X-Forwarded-Proto "\^https\$" HTTPS=on/);
  assert.match(plan.files![".dbbkp/start.sh"]!, /php artisan migrate --force/);
  assert.match(plan.files![".dbbkp/start.sh"]!, /MIGRATE_ON_START/);
  assert.deepEqual(plan.volumes?.map((v) => v.mountPath), ["/var/www/html/storage"]);
  assert.deepEqual(plan.secrets, [{ key: "APP_KEY", generator: "laravel", why: plan.secrets![0]!.why }]);
  assert.deepEqual(plan.appUrlVars, ["APP_URL"]);
  const key = generateSecret("laravel");
  assert.match(key, /^base64:/);
  assert.equal(Buffer.from(key.slice(7), "base64").length, 32);
});

test("Laravel check: example values are defaults, REDIS_HOST alone is not Redis, production values are set by Deploy King", () => {
  const r = analyzeProject(fixture(laravelFiles()), auto);
  assert.deepEqual(r.services, []);
  assert.deepEqual(r.env.filter((e) => e.required).map((e) => e.key), []);
  assert.ok(!r.checks.some((c) => c.id === "env"));
  const byKey = Object.fromEntries(r.env.map((e) => [e.key, e]));
  assert.equal(byKey.APP_ENV?.platform, true);
  assert.equal(byKey.APP_DEBUG?.platform, true);
  assert.equal(byKey.APP_KEY?.canGenerate, true);
  assert.equal(byKey.APP_KEY?.generator, "laravel");
  assert.equal(byKey.SESSION_DOMAIN?.canGenerate, false, "null is a value, not a secret to generate");
  assert.equal(byKey.APP_URL?.appUrl, true);
  assert.equal(byKey.VITE_APP_NAME?.value, "", "values that refer to other variables are not copied");
  assert.deepEqual(r.suggestions, []);
});

test("Laravel: Redis when the app is set to use it, MySQL when DB_CONNECTION says so", () => {
  const files = laravelFiles();
  files[".env.example"] = String(files[".env.example"]).replace("CACHE_STORE=database", "CACHE_STORE=redis").replace("DB_CONNECTION=sqlite", "DB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_DATABASE=laravel");
  const dir = fixture(files);
  const r = analyzeProject(dir, auto);
  assert.deepEqual(r.services.sort(), ["mysql", "redis"]);
  assert.match(createBuildPlan(dir, auto).dockerfile!, /install-php-extensions .*\bredis\b/);
  assert.ok(r.env.find((e) => e.key === "DB_HOST")?.required);
  assert.equal(r.verdict, "needs-input");
});

test("Laravel: queue worker and scheduler are suggested when used", () => {
  const dir = fixture(
    laravelFiles({
      "app/Jobs/SendMail.php": "<?php\nclass SendMail implements ShouldQueue {}\n",
      "routes/console.php": "<?php\nuse Illuminate\\Support\\Facades\\Schedule;\nSchedule::command('emails:send')->daily();\n",
    })
  );
  const r = analyzeProject(dir, auto);
  assert.deepEqual(r.suggestions.map((s) => s.command), ["php artisan queue:work --tries=3 --max-time=3600", "php artisan schedule:run"]);
  assert.ok(r.checks.some((c) => c.id === "suggest:queue"));
});

// ─── Every other kind of project ─────────────────────────────────────────────

type Case = { name: string; files: Record<string, string | object>; runtime: string; framework?: string | null; port?: number; dockerfile?: RegExp[]; type?: string };

const pkg = (deps: Record<string, string>, scripts: Record<string, string> = {}, extra: object = {}) => ({ name: "app", scripts, dependencies: deps, ...extra });

const CASES: Case[] = [
  { name: "Symfony", files: { "composer.json": { require: { php: ">=8.2", "symfony/framework-bundle": "7.3.*", "doctrine/orm": "^3" } }, "public/index.php": "<?php", "bin/console": "", ".env": "APP_ENV=dev" }, runtime: "php", framework: "Symfony", dockerfile: [/php:8\.2-apache/, /pdo_pgsql/, /APP_ENV=prod/] },
  { name: "plain PHP", files: { "index.php": "<?php echo 1;" }, runtime: "php", framework: null, dockerfile: [/php:8\.3-apache/, /mysqli/] },
  { name: "WordPress from a repository", files: { "wp-config-sample.php": "<?php", "wp-content/themes/mine/style.css": "/* */", "index.php": "<?php" }, runtime: "php", framework: "WordPress", dockerfile: [/^FROM wordpress:php8\.3-apache$/m, /\/usr\/src\/wordpress\/wp-content/] },
  { name: "Next.js standalone", files: { "package.json": pkg({ next: "15", react: "19" }, { build: "next build", start: "next start" }), "package-lock.json": "{}", "next.config.mjs": "export default { output: 'standalone' }" }, runtime: "node", framework: "Next.js", port: 3000, dockerfile: [/\.next\/standalone/, /CMD \["node", "server\.js"\]/] },
  { name: "Next.js", files: { "package.json": pkg({ next: "15" }, { build: "next build", start: "next start" }), "package-lock.json": "{}" }, runtime: "node", framework: "Next.js", dockerfile: [/CMD \["sh","-c","npm start"\]/] },
  { name: "Nuxt", files: { "package.json": pkg({ nuxt: "^4" }, { build: "nuxt build", dev: "nuxt dev", postinstall: "nuxt prepare" }) }, runtime: "node", framework: "Nuxt", dockerfile: [/node \.output\/server\/index\.mjs/] },
  { name: "Nuxt generate (static)", files: { "package.json": pkg({ nuxt: "^4" }, { build: "nuxt generate" }) }, runtime: "node-static", framework: "Nuxt" },
  { name: "React Router", files: { "package.json": pkg({ "@react-router/node": "7", "@react-router/serve": "7" }, { build: "react-router build", start: "react-router-serve ./build/server/index.js" }, { devDependencies: { "@react-router/dev": "7" } }) }, runtime: "node", framework: "React Router", dockerfile: [/npm start/] },
  { name: "Remix", files: { "package.json": pkg({ "@remix-run/node": "2", "@remix-run/react": "2" }, { build: "remix vite:build", start: "remix-serve ./build/server/index.js" }) }, runtime: "node", framework: "Remix" },
  { name: "SvelteKit with adapter-auto", files: { "package.json": pkg({}, { build: "vite build" }, { devDependencies: { "@sveltejs/kit": "2", "@sveltejs/adapter-auto": "3", vite: "6" } }), "svelte.config.js": "import adapter from '@sveltejs/adapter-auto';" }, runtime: "node", framework: "SvelteKit", dockerfile: [/adapter-node/, /CMD \["sh","-c","node build"\]/] },
  { name: "Astro static", files: { "package.json": pkg({ astro: "5" }, { build: "astro build", dev: "astro dev" }) }, runtime: "node-static", framework: "Astro", port: 80, dockerfile: [/FROM nginx:alpine/] },
  { name: "Astro SSR", files: { "package.json": pkg({ astro: "5", "@astrojs/node": "9" }, { build: "astro build" }) }, runtime: "node", framework: "Astro", dockerfile: [/dist\/server\/entry\.mjs/] },
  { name: "Vite SPA", files: { "package.json": pkg({ react: "19" }, { build: "vite build", dev: "vite", preview: "vite preview" }, { devDependencies: { vite: "6" } }), "index.html": "<div id=root>" }, runtime: "node-static", framework: "React" },
  { name: "Angular (ng serve is not a production start)", files: { "package.json": pkg({ "@angular/core": "20" }, { start: "ng serve", build: "ng build" }, { devDependencies: { "@angular/cli": "20" } }) }, runtime: "node-static", framework: "Angular", dockerfile: [/find dist build out -maxdepth 3/] },
  { name: "NestJS", files: { "package.json": pkg({ "@nestjs/core": "11" }, { build: "nest build", start: "nest start", "start:prod": "node dist/main" }), "package-lock.json": "{}" }, runtime: "node", framework: "NestJS", dockerfile: [/npm run start:prod/] },
  { name: "Express", files: { "package.json": pkg({ express: "5" }), "server.js": "require('express')().listen(process.env.PORT)" }, runtime: "node", framework: "Express", dockerfile: [/node server\.js/] },
  { name: "Fastify", files: { "package.json": pkg({ fastify: "5" }, { start: "node index.js" }), "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" }, runtime: "node", framework: "Fastify", dockerfile: [/npm install -g pnpm@10/, /pnpm install --frozen-lockfile/] },
  { name: "Hono on Node", files: { "package.json": pkg({ hono: "4", "@hono/node-server": "1" }, { start: "node dist/index.js", build: "tsc" }) }, runtime: "node", framework: "Hono" },
  { name: "Bun", files: { "package.json": pkg({ hono: "4" }), "bun.lock": "{}", "index.ts": "export default {}" }, runtime: "bun", dockerfile: [/FROM oven\/bun:1/, /bun install --frozen-lockfile/, /bun run index\.ts/] },
  { name: "Deno", files: { "deno.json": { tasks: { start: "deno run -A main.ts" } }, "main.ts": "Deno.serve(() => new Response('hi'))" }, runtime: "deno", port: 8000, dockerfile: [/FROM denoland\/deno:2/, /deno task start/] },
  { name: "Django", files: { "manage.py": "", "requirements.txt": "Django==5.2\n", "mysite/settings.py": "DATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3'}}", "mysite/wsgi.py": "" }, runtime: "python", framework: "Django", port: 8000, dockerfile: [/gunicorn mysite\.wsgi/, /manage\.py migrate/, /pip install gunicorn/] },
  { name: "Flask", files: { "requirements.txt": "flask\ngunicorn\n", "app.py": "from flask import Flask\napp = Flask(__name__)\n" }, runtime: "python", framework: "Flask", dockerfile: [/gunicorn .*'app:app'/] },
  { name: "Flask factory", files: { "requirements.txt": "Flask>=3\n", "app/__init__.py": "def create_app():\n    pass\n" }, runtime: "python", framework: "Flask", dockerfile: [/'app:create_app\(\)'/] },
  { name: "FastAPI (uvicorn)", files: { "pyproject.toml": '[project]\nname = "api"\nrequires-python = ">=3.11"\ndependencies = ["fastapi[standard]"]\n', "uv.lock": "", "app/main.py": "from fastapi import FastAPI\napp = FastAPI()\n" }, runtime: "python", framework: "FastAPI", dockerfile: [/python:3\.12-slim/, /uv sync --frozen --no-dev/, /uvicorn app\.main:app --host 0\.0\.0\.0 --port \$PORT/] },
  { name: "Ruby on Rails", files: { Gemfile: 'source "https://rubygems.org"\ngem "rails", "~> 8.0"\n', "Gemfile.lock": "GEM\n  specs:\n    rails (8.0.1)\n    sqlite3 (2.1)\n    solid_queue (1.1)\n", "config/application.rb": "", ".ruby-version": "3.3.6\n", "bin/jobs": "" }, runtime: "ruby", framework: "Ruby on Rails", port: 3000, dockerfile: [/FROM ruby:3\.3-slim AS base/, /assets:precompile|bundle install/, /ENTRYPOINT \["dk-rails-start"\]/] },
  { name: "Sinatra", files: { Gemfile: 'gem "sinatra"\n', "config.ru": "run App" }, runtime: "ruby", framework: "Sinatra", dockerfile: [/rackup --host 0\.0\.0\.0/] },
  { name: "Go with cmd/", files: { "go.mod": "module example.com/app\n\ngo 1.24.2\n\nrequire github.com/go-chi/chi/v5 v5.2.0\n", "cmd/server/main.go": "package main\nfunc main() {}\n" }, runtime: "go", framework: "chi", port: 8080, dockerfile: [/golang:1\.24-alpine/, /go build .* \.\/cmd\/server/] },
  { name: "Rust", files: { "Cargo.toml": '[package]\nname = "hello-web"\nversion = "0.1.0"\n\n[dependencies]\naxum = "0.8"\n', "src/main.rs": "fn main() {}" }, runtime: "rust", framework: "Axum", dockerfile: [/cargo build --release/, /target\/release\/hello-web/] },
  { name: "Spring Boot with Maven", files: { "pom.xml": "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent><properties><java.version>21</java.version></properties></project>", mvnw: "" }, runtime: "java", framework: "Spring Boot", dockerfile: [/eclipse-temurin:21-jdk AS build/, /\.\/mvnw -B -DskipTests package/, /eclipse-temurin:21-jre/, /SERVER_PORT=8080/] },
  { name: "Spring Boot with Gradle", files: { "build.gradle.kts": 'plugins { id("org.springframework.boot") version "3.5.0" }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\n', gradlew: "" }, runtime: "java", framework: "Spring Boot", dockerfile: [/\.\/gradlew --no-daemon bootJar/, /eclipse-temurin:17-jre/] },
  { name: ".NET", files: { "src/Web/Web.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup></Project>', "tests/Web.Tests/Web.Tests.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>' }, runtime: "dotnet", framework: "ASP.NET Core", port: 8080, dockerfile: [/dotnet\/sdk:9\.0/, /dotnet publish src\/Web\/Web\.csproj/, /"dotnet","Web\.dll"/, /ASPNETCORE_HTTP_PORTS=8080/] },
  { name: "static HTML", files: { "index.html": "<h1>hi</h1>" }, runtime: "static", framework: "Static HTML", port: 80 },
  { name: "an existing Dockerfile", files: { Dockerfile: "FROM nginx\nEXPOSE 8081\n", "package.json": pkg({ express: "5" }) }, runtime: "docker", port: 8081 },
  { name: "Gemfile + package.json: Rails wins over the asset build", files: { Gemfile: 'gem "rails"\n', "config/application.rb": "", "package.json": pkg({}, { build: "esbuild app/javascript/*.* --bundle" }, { devDependencies: { esbuild: "0.24" } }) }, runtime: "ruby", framework: "Ruby on Rails", dockerfile: [/COPY --from=node:22-bookworm-slim/] },
  { name: "Django + Vite assets: Django wins", files: { "manage.py": "", "requirements.txt": "django\n", "site/wsgi.py": "", "site/settings.py": "", "package.json": pkg({}, { build: "vite build" }, { devDependencies: { vite: "6" } }) }, runtime: "python", framework: "Django" },
];

for (const c of CASES) {
  test(`detects and plans: ${c.name}`, () => {
    const dir = fixture(c.files);
    const plan = createBuildPlan(dir, { type: c.type ?? "auto" });
    assert.equal(plan.runtime, c.runtime, plan.notes.join(" | "));
    const r = analyzeProject(dir, { type: c.type ?? "auto" });
    if (c.framework !== undefined) assert.equal(r.framework, c.framework);
    if (c.port) assert.equal(plan.port, c.port);
    for (const re of c.dockerfile ?? []) assert.match(plan.dockerfile ?? fs.readFileSync(path.join(dir, "Dockerfile"), "utf8"), re);
    assert.notEqual(r.verdict, "not-deployable", r.summary);
    assert.equal(r.plan?.dockerfile, plan.dockerfile ?? fs.readFileSync(path.join(dir, "Dockerfile"), "utf8"));
  });
}

test("a runtime picked by hand still works (Build as)", () => {
  const dir = fixture({ "index.php": "<?php", "index.html": "<h1>" });
  assert.equal(createBuildPlan(dir, { type: "static" }).runtime, "static");
  assert.equal(createBuildPlan(dir, { type: "php" }).runtime, "php");
  assert.throws(() => createBuildPlan(dir, { type: "go" }), /needs a go\.mod/);
});

test("Root directory: every kind of project builds from a folder of a monorepo", () => {
  const repo = fixture({
    "package.json": { private: true, workspaces: ["apps/*"] },
    "apps/api/artisan": "",
    "apps/api/composer.json": { require: { php: "^8.4", "laravel/framework": "^12.0" } },
    "apps/web/package.json": pkg({ next: "15" }, { build: "next build", start: "next start" }),
    "services/py/requirements.txt": "fastapi\n",
    "services/py/main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
  });
  assert.equal(createBuildPlan(resolveBuildRoot(repo, "apps/api"), auto).framework, "Laravel");
  assert.match(createBuildPlan(resolveBuildRoot(repo, "apps/api"), auto).dockerfile!, /php:8\.4-apache/);
  assert.equal(createBuildPlan(resolveBuildRoot(repo, "apps/web"), auto).framework, "Next.js");
  assert.equal(createBuildPlan(resolveBuildRoot(repo, "services/py"), auto).framework, "FastAPI");
  assert.throws(() => resolveBuildRoot(repo, "../etc"));
});

test("every build type has a label and a planner, and the panel's Build as list matches", () => {
  for (const b of BUILD_TYPES) {
    assert.ok(RUNTIME_LABEL[b.value] || b.value === "auto", `label for ${b.value}`);
  }
  const panel = fs.readFileSync(path.join(__dirname, "../../../apps/panel/src/app/apps/new/page.tsx"), "utf8");
  const list = panel.slice(panel.indexOf("const BUILD_AS"), panel.indexOf("];", panel.indexOf("const BUILD_AS")));
  const values = [...list.matchAll(/v: "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(values, BUILD_TYPES.map((b) => b.value));
});

// ─── Failures that explain themselves ────────────────────────────────────────

test("explains known failures in one sentence, with a one-click fix where there is one", () => {
  const php = explainFailure({
    stage: "build",
    message: "Build failed: The command returned a non-zero code: 2",
    log: "Problem 1\n    - Root composer.json requires php ^8.3 but your php version (8.2.29) does not satisfy that requirement.",
    php: "8.2",
  });
  assert.equal(php?.cause, "php-version");
  assert.deepEqual(php?.fix, { kind: "php-version", version: "8.3" });
  assert.match(php!.sentence, /needs PHP 8\.3.*Build with PHP 8\.3/);

  const ext = explainFailure({ stage: "build", message: "", log: "    - league/flysystem 3.0 requires ext-fileinfo * -> it is missing from your system. Install or enable PHP's fileinfo extension." });
  assert.equal(ext?.cause, "php-extension");
  assert.match(ext!.sentence, /"ext-fileinfo": "\*"/);

  assert.equal(explainFailure({ stage: "build", message: "", log: "npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync." })?.cause, "lockfile");
  assert.equal(explainFailure({ stage: "build", message: "", log: " ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\"" })?.cause, "lockfile");
  assert.equal(explainFailure({ stage: "build", message: "", log: "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory" })?.cause, "memory-build");
  assert.equal(explainFailure({ stage: "start", message: "The app exited during startup (exit code 137, killed for using too much memory)." })?.fix?.kind, "memory");
  const node = explainFailure({ stage: "build", message: "", log: 'npm warn EBADENGINE Unsupported engine { required: { node: ">=24" } }', node: "22" });
  assert.equal(node?.fix?.kind, "node-version");
  assert.equal(explainFailure({ stage: "start", message: "Health check timed out: nothing answered on port 3000 within 120s.", port: 3000 })?.cause, "health");
  assert.equal(explainFailure({ stage: "start", message: "The app is listening on 127.0.0.1:3000, which only accepts connections from inside the container." })?.cause, "loopback");
  assert.equal(explainFailure({ stage: "start", message: "Nothing is listening on port 3000; the app is listening on 8080." })?.cause, "port");
  assert.equal(explainFailure({ stage: "start", message: "The app exited", log: "Illuminate\\Encryption\\MissingAppKeyException: No application encryption key has been specified." })?.cause, "laravel-app-key");
  assert.equal(explainFailure({ stage: "start", message: "x", log: "SQLSTATE[HY000] [2002] Connection refused (Connection: mysql, SQL: select 1)" })?.cause, "database");
  assert.equal(explainFailure({ stage: "build", message: 'Could not work out how to start this app: package.json has no "start" script' })?.cause, "start-command");
  assert.equal(
    explainFailure({ stage: "build", message: "", log: 'Root composer.json requires laravel/framework ^11.31, found laravel/framework[v11.31.0, ..., v11.57.2] but these were not loaded, because they are affected by security advisories ("PKSA-yxbx")' })?.cause,
    "security-advisory"
  );
  assert.equal(explainFailure({ stage: "build", message: "something nobody has seen before" }), null);
});
