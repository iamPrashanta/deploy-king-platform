import fs from "fs";
import path from "path";
import { createBuildPlan } from "./index";
import { detectProject } from "./detect";
import { nodeFrameworkName, NODE_SERVER_FRAMEWORKS } from "./node";
import { isLaravel, laravelFacts } from "./php";
import { pythonText } from "./python";
import type { BuildPlan, CheckLevel, Finding, PlanVolume, SiteBuildSettings, Suggestion, VersionChoice } from "./types";
import { GENERATED_DOCKERFILE, RUNTIME_LABEL, list } from "./util";

/**
 * Project check.
 *
 * Runs before anything is built and answers three questions for the user:
 * what is this project, can Deploy King run it, and what do we still need from
 * you. It only reads files, so it is safe to run on any repository.
 */

export type { CheckLevel, Finding };
export type Verdict = "ready" | "needs-input" | "not-deployable";
export type ServiceKind = "postgres" | "mysql" | "mongodb" | "redis";

export interface Fact {
  label: string;
  value: string;
}

export interface EnvHint {
  key: string;
  /** Value as written in the example file, shown as a hint. */
  example: string;
  /** Value to start from: the example value, or "" when it is a placeholder. */
  value: string;
  /** The example value is a placeholder that has to be replaced. */
  placeholder: boolean;
  /** A random secret is fine, so the panel can generate one. */
  canGenerate: boolean;
  /** Format of a generated secret: 64 hex characters, or Laravel's "base64:" key. */
  generator?: "hex" | "laravel";
  /** The app's own public URL (NEXTAUTH_URL, APP_URL, ...); the panel fills in the domain. */
  appUrl?: boolean;
  /** Set by Deploy King itself (PORT, HOST, or a production default of the image); the user never needs to fill it in. */
  platform: boolean;
  /** The app cannot start without it (a database address it really uses, ...). Empty example values are not required: they are defaults. */
  required: boolean;
  /** Why it is required, or what Deploy King sets it to. */
  note?: string;
  /** Example file the variable came from. */
  source: string;
}

export interface QuestionOption {
  value: string;
  label: string;
  detail?: string;
}

/** Something the user has to decide before the first deploy. */
export interface Question {
  id: string;
  kind: "confirm" | "select";
  title: string;
  detail?: string;
  options?: QuestionOption[];
  default: string;
  /** Value the question is about, e.g. the port found in the code. */
  suggested?: string;
}

export interface ProjectReport {
  verdict: Verdict;
  summary: string;
  framework: string | null;
  runtime: string | null;
  port: number | null;
  facts: Fact[];
  checks: Finding[];
  env: EnvHint[];
  services: ServiceKind[];
  questions: Question[];
  /** Workers and scheduled jobs worth adding after the first deploy. Suggested only. */
  suggestions: Suggestion[];
  /** Folders kept on a volume across deploys. */
  volumes: PlanVolume[];
  /** Language versions the build uses (the same ones the deploy uses). */
  versions: Record<string, VersionChoice>;
  plan: {
    runtime: string;
    port: number;
    notes: string[];
    dockerfile: string;
    usesRepoDockerfile: boolean;
  } | null;
  /** The planner's error when the project cannot be built as is. */
  error: string | null;
  stats: { files: number; bytes: number; truncated: boolean };
}

// ─── file helpers ────────────────────────────────────────────────────────────

const has = (dir: string, ...parts: string[]) => fs.existsSync(path.join(dir, ...parts));
const read = (dir: string, file: string, max = 512 * 1024) => {
  try {
    const p = path.join(dir, file);
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > max) return "";
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
};
const readJson = (dir: string, file: string): any => {
  try {
    return JSON.parse(read(dir, file) || "null");
  } catch {
    return null;
  }
};

const SKIP_DIRS = new Set([".git", "node_modules", "vendor", ".venv", "venv", "__pycache__", ".next", "dist", "build", ".cache"]);

function walk(dir: string, limit = 50_000) {
  let files = 0;
  let bytes = 0;
  let truncated = false;
  const exts = new Map<string, number>();
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(path.join(cur, e.name));
        continue;
      }
      if (!e.isFile()) continue;
      if (++files > limit) {
        truncated = true;
        return { files, bytes, truncated, exts };
      }
      try {
        bytes += fs.statSync(path.join(cur, e.name)).size;
      } catch {}
      const ext = path.extname(e.name).toLowerCase() || e.name.toLowerCase();
      exts.set(ext, (exts.get(ext) ?? 0) + 1);
    }
  }
  return { files, bytes, truncated, exts };
}

const formatBytes = (n: number) =>
  n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

// ─── detection ───────────────────────────────────────────────────────────────

function nodePackageManager(dir: string): string {
  if (has(dir, "pnpm-lock.yaml")) return "pnpm";
  if (has(dir, "yarn.lock")) return "yarn";
  if (has(dir, "bun.lockb") || has(dir, "bun.lock")) return "bun";
  return "npm";
}

function pythonPackageManager(dir: string): string {
  if (has(dir, "uv.lock")) return "uv";
  if (has(dir, "poetry.lock")) return "poetry";
  if (has(dir, "Pipfile")) return "pipenv";
  return "pip";
}

const ENV_EXAMPLE_FILES = [".env.example", ".env.sample", ".env.template", ".env.dist", "example.env", ".env.local.example", ".env.development.example"];

/** Variables Deploy King sets on every container. */
const PLATFORM_VARS = new Set(["PORT", "HOST", "HOSTNAME", "NODE_ENV"]);

const THIRD_PARTY = /^(STRIPE|AWS|S3_|GITHUB|GITLAB|GOOGLE|GCP|OPENAI|ANTHROPIC|SENDGRID|MAILGUN|MAILCHIMP|POSTMARK|RESEND|TWILIO|SUPABASE|CLOUDINARY|FIREBASE|PAYPAL|RAZORPAY|SLACK|DISCORD|TELEGRAM|SENTRY|ALGOLIA|PUSHER|CLERK|AUTH0|OKTA|SMTP|MAIL_|SPOTIFY|TWITTER|FACEBOOK|META_|LINKEDIN|HUGGING|REPLICATE|GROQ|MISTRAL|COHERE|PINECONE|UPSTASH|VERCEL|NETLIFY)/;
const GENERATABLE = /(SECRET$|_SALT$|SIGNING_KEY$|ENCRYPTION_KEY$|^APP_KEY$|^SECRET_KEY$|^(JWT|SESSION|COOKIE)_(SECRET|KEY)$|^NEXTAUTH_SECRET$|^AUTH_SECRET$)/;

function isPlaceholder(value: string) {
  const v = value.trim();
  if (!v) return true;
  return (
    /^<.*>$/.test(v) ||
    /^(x{3,}|\.\.\.|\*+|todo|tbd|changeme|change[-_ ]?me|replace[-_ ]?me|secret|your[-_ ].*|.*[-_]here|sk_test_\.\.\.|pk_test_\.\.\.)$/i.test(v) ||
    /\byour[-_ ]/i.test(v) ||
    /^(xxx|abc|123456|password)$/i.test(v)
  );
}

const APP_URL_VARS = /^(NEXTAUTH_URL|AUTH_URL|APP_URL|SITE_URL|PUBLIC_URL|BASE_URL|NEXT_PUBLIC_(SITE|APP|BASE)_URL|VITE_(APP|SITE|BASE)_URL|ORIGIN|FRONTEND_URL|WEBSITE_URL)$/;
// Connection settings whose example value points at the developer's own machine, which is useless in a container.
const LOCAL_ONLY = /(^DATABASE_URL$|_DATABASE_URL$|_URI$|^REDIS_URL$|^MONGO(DB)?_URL$|^DB_HOST$|^REDIS_HOST$|^POSTGRES_HOST$|^MYSQL_HOST$)/;
const isLocal = (v: string) => /(localhost|127\.0\.0\.1|0\.0\.0\.0|host\.docker\.internal)/i.test(v);

/** An example value written to be replaced: <your key>, changeme, xxx, your-api-key. Not an empty value: that is a default. */
function looksLikeFillMe(value: string) {
  const v = value.trim();
  return !!v && isPlaceholder(v);
}

function parseEnvExample(dir: string, plan: BuildPlan | null): EnvHint[] {
  const out = new Map<string, EnvHint>();
  const imageEnv = plan?.env ?? {};
  const secrets = new Map((plan?.secrets ?? []).map((s) => [s.key, s]));
  const appUrlVars = new Set(plan?.appUrlVars ?? []);
  for (const file of ENV_EXAMPLE_FILES) {
    const text = read(dir, file, 64 * 1024);
    if (!text) continue;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!m) continue;
      const key = m[1] ?? "";
      if (out.has(key)) continue;
      let value = (m[2] ?? "").trim();
      const quoted = value.match(/^(['"])(.*)\1/);
      value = quoted ? (quoted[2] ?? "") : value.replace(/\s+#.*$/, "");
      const appUrl = APP_URL_VARS.test(key) || appUrlVars.has(key);
      const localOnly = LOCAL_ONLY.test(key) && isLocal(value);
      const placeholder = isPlaceholder(value) || localOnly;
      const secret = secrets.get(key);
      const canGenerate = !!secret || (placeholder && GENERATABLE.test(key) && !THIRD_PARTY.test(key));
      const image = imageEnv[key];
      const platform = PLATFORM_VARS.has(key) || image !== undefined;
      out.set(key, {
        key,
        example: value,
        // A local-only address (127.0.0.1) is useless in a container; other example values are the app's defaults.
        // "${APP_NAME}"-style values refer to other variables, which only a .env file expands.
        value: placeholder || appUrl || platform || /\$\{\w+\}/.test(value) ? "" : value,
        placeholder: placeholder && !appUrl && !platform,
        canGenerate,
        ...(canGenerate ? { generator: secret?.generator ?? (key === "APP_KEY" ? ("laravel" as const) : ("hex" as const)) } : {}),
        ...(appUrl ? { appUrl: true } : {}),
        platform,
        required: false,
        ...(image !== undefined ? { note: `Deploy King sets ${image === "" ? "it" : `"${image}"`} for production` } : secret ? { note: `Generated once and kept: ${secret.why}` } : {}),
        source: file,
      });
    }
  }
  return [...out.values()].slice(0, 100);
}

function detectServices(dir: string, framework: string | null, env: EnvHint[]): ServiceKind[] {
  const pkg = readJson(dir, "package.json");
  const laravel = framework === "Laravel" && isLaravel(dir) ? laravelFacts(dir) : null;
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const py = pythonText(dir);
  const composer = JSON.stringify(readJson(dir, "composer.json")?.require || {});
  const gomod = read(dir, "go.mod");
  const prisma = (read(dir, "prisma/schema.prisma") || read(dir, "schema.prisma")).match(/provider\s*=\s*"(postgresql|mysql|mongodb|sqlite|cockroachdb)"/)?.[1];
  const envText = env.map((e) => `${e.key}=${e.value}`).join("\n");
  const envDb = laravel ? laravel.db : envText.match(/^(?:DB_CONNECTION|DATABASE_ENGINE)=(\w+)/m)?.[1]?.toLowerCase();
  const dbUrl = envText.match(/^DATABASE_URL=(\w+):/m)?.[1]?.toLowerCase();

  const found = new Set<ServiceKind>();
  if (
    deps.pg || deps.postgres || deps["@neondatabase/serverless"] || deps["pg-promise"] ||
    prisma === "postgresql" || prisma === "cockroachdb" ||
    /\b(psycopg2?|psycopg2-binary|asyncpg|psycopg\[)/.test(py) ||
    gomod.includes("github.com/lib/pq") || gomod.includes("github.com/jackc/pgx") || /^\s{4}pg \(/m.test(read(dir, "Gemfile.lock")) ||
    envDb === "pgsql" || envDb === "postgres" || envDb === "postgresql" || dbUrl?.startsWith("postgres")
  ) found.add("postgres");
  if (
    deps.mysql || deps.mysql2 || prisma === "mysql" ||
    /\b(pymysql|mysqlclient|mysql-connector-python|aiomysql)\b/.test(py) ||
    gomod.includes("github.com/go-sql-driver/mysql") || /^\s{4}mysql2 \(/m.test(read(dir, "Gemfile.lock")) ||
    envDb === "mysql" || envDb === "mariadb" || dbUrl === "mysql" || framework === "WordPress"
  ) found.add("mysql");
  if (deps.mongoose || deps.mongodb || prisma === "mongodb" || /\b(pymongo|motor|mongoengine)\b/.test(py) || gomod.includes("go.mongodb.org/mongo-driver") || dbUrl?.startsWith("mongodb"))
    found.add("mongodb");
  // Redis only when the project really uses it: a client library, or Laravel set to use it. A REDIS_HOST line in
  // an example file is not enough (every new Laravel app has one).
  if (deps.redis || deps.ioredis || deps.bullmq || deps.bull || /\b(redis|django-redis|celery\[redis\])\b/.test(py) || (laravel ? laravel.redis : composer.includes("predis")) || gomod.includes("redis/go-redis") || /^\s{4}(redis|sidekiq) \(/m.test(read(dir, "Gemfile.lock")))
    found.add("redis");
  return [...found];
}

const SERVICE_LABEL: Record<ServiceKind, string> = { postgres: "PostgreSQL", mysql: "MySQL", mongodb: "MongoDB", redis: "Redis" };
const SERVICE_VAR: Record<ServiceKind, string> = { postgres: "DATABASE_URL", mysql: "DATABASE_URL", mongodb: "MONGODB_URI", redis: "REDIS_URL" };

/** Port the code itself listens on when it ignores $PORT, e.g. `app.listen(8080)`. */
function hardcodedPort(dir: string, pkg: any): { port: number; file: string } | null {
  const candidates = [
    pkg?.main,
    "server.js", "index.js", "app.js", "main.js", "server.mjs", "index.mjs",
    "src/server.js", "src/index.js", "src/app.js", "src/main.js",
    "src/server.ts", "src/index.ts", "src/app.ts", "src/main.ts",
    "main.py", "app.py", "server.py", "run.py",
    "main.go", "cmd/server/main.go",
  ].filter((f): f is string => typeof f === "string" && !f.includes(".."));
  for (const file of [...new Set(candidates)]) {
    const text = read(dir, file, 256 * 1024);
    if (!text) continue;
    if (/process\.env\.PORT|process\.env\[['"]PORT['"]\]|os\.environ(?:\.get)?\(?\[?['"]PORT['"]|os\.getenv\(['"]PORT['"]|os\.Getenv\("PORT"\)/.test(text)) return null;
    const m =
      text.match(/\.listen\(\s*(\d{2,5})\b/) ||
      text.match(/ListenAndServe\(\s*"[^"]*:(\d{2,5})"/) ||
      text.match(/\.run\([^)]*\bport\s*=\s*(\d{2,5})/) ||
      text.match(/\bPORT\s*=\s*(\d{2,5})\b/);
    if (m) {
      const port = Number(m[1]);
      if (port > 0 && port < 65536) return { port, file };
    }
  }
  return null;
}

function scriptsOnly(exts: Map<string, number>) {
  const total = [...exts.values()].reduce((a, b) => a + b, 0);
  const scripts = (exts.get(".sh") ?? 0) + (exts.get(".bash") ?? 0);
  return scripts > 0 && scripts / Math.max(1, total) > 0.3;
}

function isMonorepo(dir: string, pkg: any) {
  return has(dir, "pnpm-workspace.yaml") || has(dir, "turbo.json") || has(dir, "lerna.json") || has(dir, "nx.json") || Array.isArray(pkg?.workspaces) || !!pkg?.workspaces?.packages;
}


// ─── main entry ──────────────────────────────────────────────────────────────

export function analyzeProject(dir: string, site: SiteBuildSettings = { type: "auto" }): ProjectReport {
  const checks: Finding[] = [];
  const facts: Fact[] = [];
  const questions: Question[] = [];
  const pkg = readJson(dir, "package.json");
  const stats = walk(dir);

  // 1. Can we build it at all? The same planner the deploy uses, with the same settings.
  let plan: BuildPlan | null = null;
  let error: string | null = null;
  try {
    plan = createBuildPlan(dir, site);
  } catch (err: any) {
    error = String(err?.message || err);
  }

  const runtime = plan?.runtime ?? null;
  const detected = detectProject(dir);
  const framework = plan?.framework ?? detected?.framework ?? (pkg ? nodeFramework(pkg) : null) ?? (runtime === "static" ? "Static HTML" : null);

  const env = parseEnvExample(dir, plan);
  const services = detectServices(dir, framework, env);

  // A variable is required only when the app cannot start without it: the address of a service it really uses,
  // or one the framework itself needs (WordPress' database). Empty example values are defaults.
  const serviceVar = (s: ServiceKind) => {
    const keys = new Set(env.map((e) => e.key));
    if (s === "redis") return ["REDIS_URL", "REDIS_HOST"].find((k) => keys.has(k)) ?? SERVICE_VAR[s];
    if (s === "mongodb") return ["MONGODB_URI", "MONGO_URI", "MONGO_URL", "MONGODB_URL", "DATABASE_URL"].find((k) => keys.has(k)) ?? SERVICE_VAR[s];
    if (framework === "WordPress") return "WORDPRESS_DB_HOST";
    return ["DATABASE_URL", "DB_URL", "POSTGRES_URL", "MYSQL_URL", "DB_HOST"].find((k) => keys.has(k)) ?? SERVICE_VAR[s];
  };
  for (const s of services) {
    const e = env.find((x) => x.key === serviceVar(s));
    if (e && !e.value && !e.platform) {
      e.required = true;
      e.note = `The address of the ${SERVICE_LABEL[s]} server`;
    }
  }
  for (const r of plan?.requiredVars ?? []) {
    const e = env.find((x) => x.key === r.key);
    if (e) {
      e.required = !e.value;
      e.note = r.why;
    } else env.push({ key: r.key, example: "", value: "", placeholder: true, canGenerate: false, platform: false, required: true, note: r.why, source: "Deploy King" });
  }

  // 2. Facts shown at the top of the report
  if (framework) facts.push({ label: "Framework", value: framework });
  if (runtime) facts.push({ label: "Runs as", value: RUNTIME_LABEL[runtime] ?? runtime });
  if (plan) facts.push({ label: "Port", value: String(plan.port) });
  const versions: Record<string, VersionChoice> = {};
  for (const [lang, v] of Object.entries(plan?.versions ?? {})) {
    if (!v) continue;
    versions[lang] = v;
    const name = { php: "PHP", node: "Node.js", python: "Python", ruby: "Ruby", go: "Go", java: "Java", dotnet: ".NET" }[lang] ?? lang;
    facts.push({ label: name, value: v.source === "default" ? v.version : `${v.version} (${v.source})` });
  }
  if (pkg) {
    facts.push({ label: "Package manager", value: nodePackageManager(dir) });
    if (pkg.scripts?.build) facts.push({ label: "Build", value: String(pkg.scripts.build).slice(0, 120) });
    if (pkg.scripts?.start) facts.push({ label: "Start", value: String(pkg.scripts.start).slice(0, 120) });
  } else if (runtime === "python") {
    facts.push({ label: "Package manager", value: pythonPackageManager(dir) });
  }
  if (has(dir, "composer.json") && runtime === "php") facts.push({ label: "PHP packages", value: has(dir, "composer.lock") ? "composer (locked)" : "composer (no lockfile)" });
  if (services.length) facts.push({ label: "Uses", value: services.map((s) => SERVICE_LABEL[s]).join(", ") });
  if (plan?.volumes?.length) facts.push({ label: "Keeps data in", value: plan.volumes.map((v) => v.mountPath).join(", ") });
  if (env.length) facts.push({ label: "Variables", value: `${env.length} in ${env.find((e) => e.source !== "Deploy King")?.source ?? "the app's settings"}` });
  facts.push({ label: "Size", value: `${stats.truncated ? "over " : ""}${stats.files.toLocaleString("en")} files, ${formatBytes(stats.bytes)}` });

  // 3. Checks
  // A library can still "plan" (node index.js) and then exit straight away.
  const looksLibrary =
    !!pkg && runtime === "node" && !pkg.scripts?.start && !site.startCommand && !has(dir, "Procfile") && !has(dir, "Dockerfile") &&
    !(framework && NODE_SERVER_FRAMEWORKS.has(framework)) && !!(pkg.bin || pkg.types || pkg.exports);
  if (looksLibrary) {
    checks.push({
      id: "runnable",
      level: "bad",
      title: "Looks like a library or CLI, not a web app",
      detail: 'package.json publishes a package (bin/types/exports), has no "start" script and no web framework. Set a start command that runs a server, or add a Dockerfile.',
    });
  } else if (plan) {
    checks.push({
      id: "runnable",
      level: "ok",
      title: `Can be built and served as ${RUNTIME_LABEL[plan.runtime] ?? plan.runtime}`,
      detail: plan.notes.join(". "),
    });
  } else if (scriptsOnly(stats.exts) && !has(dir, "package.json") && !has(dir, "index.html")) {
    checks.push({
      id: "runnable",
      level: "bad",
      title: "No web server",
      detail: "This repository is mostly shell scripts, so it looks like a command-line tool. Deploy King runs websites and web services that answer HTTP requests.",
    });
  } else {
    checks.push({ id: "runnable", level: "bad", title: "Could not work out how to run it", ...(error ? { detail: error } : {}) });
  }
  for (const c of plan?.checks ?? []) checks.push(c);

  if (plan?.runtime === "docker") {
    const dockerText = read(dir, "Dockerfile");
    if (!/^\s*EXPOSE\s/im.test(dockerText) && !site.port) {
      checks.push({ id: "expose", level: "warn", title: "Dockerfile has no EXPOSE", detail: "Assuming the app listens on port 80. Set the port in Configure if it uses another one." });
    }
  }

  if (pkg && (runtime === "node" || runtime === "node-static" || runtime === "bun")) {
    if (!["pnpm-lock.yaml", "yarn.lock", "package-lock.json", "bun.lockb", "bun.lock", "npm-shrinkwrap.json"].some((f) => has(dir, f))) {
      checks.push({ id: "lockfile", level: "warn", title: "No lockfile", detail: "Dependencies are resolved fresh on every deploy, so two deploys of the same commit can differ." });
    } else {
      checks.push({ id: "lockfile", level: "ok", title: "Lockfile found", detail: "Installs are reproducible." });
    }
  }

  // Symfony commits .env on purpose (defaults only; secrets belong in .env.local).
  if (has(dir, ".env") && framework !== "Symfony") {
    checks.push({
      id: "dotenv",
      level: "warn",
      title: ".env is committed to the repository",
      detail: "Anyone with access to the repository can read it. Move the values into this app's variables.",
    });
  }

  for (const s of services) {
    checks.push({ id: `service:${s}`, level: "info", title: `Needs ${SERVICE_LABEL[s]}`, detail: `Connect it with ${serviceVar(s)}.` });
  }
  const prisma = (read(dir, "prisma/schema.prisma") || read(dir, "schema.prisma")).match(/provider\s*=\s*"sqlite"/);
  const sqliteElsewhere = prisma || pkg?.dependencies?.["better-sqlite3"] || pkg?.dependencies?.sqlite3 || /sqlite3/.test(read(dir, "settings.py") + read(dir, `${path.basename(dir)}/settings.py`) + findSettings(dir));
  if (sqliteElsewhere && !plan?.volumes?.length) {
    checks.push({ id: "sqlite", level: "warn", title: "Stores data in SQLite", detail: "Add a volume for the database file, or the data is lost on every deploy." });
  }
  for (const v of plan?.volumes ?? []) {
    if (!checks.some((c) => c.id.endsWith("-storage") || c.id.endsWith("-uploads"))) checks.push({ id: `volume:${v.name}`, level: "ok", title: `${v.mountPath} is kept on a volume`, detail: v.why });
  }

  const required = env.filter((e) => e.required && !e.value);
  const generated = env.filter((e) => e.canGenerate && !e.platform);
  const fillMe = env.filter((e) => !e.required && !e.canGenerate && !e.platform && !e.appUrl && looksLikeFillMe(e.example));
  if (required.length) {
    checks.push({ id: "env", level: "warn", title: `${required.length} variable${required.length === 1 ? " needs" : "s need"} a value`, detail: required.map((e) => `${e.key}${e.note ? ` (${e.note})` : ""}`).join(", ") });
  }
  if (generated.length) {
    checks.push({ id: "env-generated", level: "ok", title: `${generated.length} secret${generated.length === 1 ? " is" : "s are"} generated for you`, detail: `${generated.map((e) => e.key).join(", ")}: made once and kept with the app.` });
  }
  if (fillMe.length) {
    checks.push({ id: "env-examples", level: "info", title: `${fillMe.length} variable${fillMe.length === 1 ? " has" : "s have"} an example value only`, detail: `${fillMe.map((e) => e.key).slice(0, 8).join(", ")}${fillMe.length > 8 ? ", ..." : ""}. Set them if the app uses those features; it can start without them.` });
  }

  const suggestions = plan?.suggestions ?? [];
  for (const sg of suggestions) {
    checks.push(
      sg.kind === "worker"
        ? { id: `suggest:${sg.name}`, level: "info", title: `Add a worker after the first deploy: ${sg.command}`, detail: `${sg.why} Add it on the app's Workers tab.` }
        : { id: `suggest:${sg.name}`, level: "info", title: `Add a scheduled job after the first deploy: ${sg.command}`, detail: `${sg.why} Add it on the app's Scheduled jobs tab, every minute (${sg.schedule}).` }
    );
  }

  const compose = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"].find((f) => has(dir, f));
  if (compose && !has(dir, "Dockerfile")) {
    checks.push({ id: "compose", level: "warn", title: `${compose} found`, detail: "Deploy King deploys one service per app, so only the main app is built. Add each other service (database, worker) separately." });
  }
  if (isMonorepo(dir, pkg)) {
    checks.push({ id: "monorepo", level: "warn", title: "Monorepo", detail: "The whole repository is built as one app. Set Root directory to the app's folder, or, if the app needs other packages from the workspace, add a Dockerfile at the repository root that builds it." });
  }
  if (stats.bytes > 500 * 1024 ** 2) {
    checks.push({ id: "size", level: "warn", title: `Large repository (${formatBytes(stats.bytes)})`, detail: "Builds will be slow. Keep build output and media out of git." });
  }

  // 4. Questions for the user
  if (plan && ["node", "bun", "deno", "python", "go", "rust", "ruby", "java", "dotnet"].includes(plan.runtime) && !site.port) {
    const hard = hardcodedPort(dir, pkg);
    if (hard && hard.port !== plan.port) {
      questions.push({
        id: "port",
        kind: "confirm",
        title: `Your app listens on port ${hard.port}`,
        detail: `${hard.file} uses ${hard.port} instead of reading $PORT. Route traffic to ${hard.port}?`,
        default: "yes",
        suggested: String(hard.port),
      });
    }
  }
  for (const s of services) {
    const v = serviceVar(s);
    const declared = env.find((e) => e.key === v);
    questions.push({
      id: `service:${s}`,
      kind: "select",
      title: `This app uses ${SERVICE_LABEL[s]}`,
      detail: `Where should ${v} point?`,
      options: [
        { value: "existing", label: `I have a ${SERVICE_LABEL[s]} server`, detail: `Fill in ${v} below` },
        { value: "later", label: "I'll set it up later", detail: "The app may fail its health check until it can connect" },
      ],
      default: declared && !declared.placeholder ? "later" : "existing",
    });
  }

  // 5. Verdict
  const blocking = checks.filter((c) => c.level === "bad");
  const verdict: Verdict = blocking.length ? "not-deployable" : questions.length || required.length ? "needs-input" : "ready";
  const what = framework ? `${framework} app` : runtime ? `${RUNTIME_LABEL[runtime] ?? runtime} app` : "This project";
  const summary =
    verdict === "not-deployable"
      ? `${blocking[0]?.title ?? "Not deployable"}.`
      : verdict === "ready"
        ? `${what} on port ${plan!.port}. Ready to deploy.`
        : `${what} on port ${plan!.port}. ${[
            services.length ? `It needs ${services.map((s) => SERVICE_LABEL[s]).join(" and ")}` : "",
            required.length ? `${required.length} variable${required.length === 1 ? " needs a value" : "s need values"}` : "",
          ]
            .filter(Boolean)
            .join(", and ") || "A few questions before deploying"}.`;

  let dockerfile: string | null = plan?.dockerfile ?? null;
  if (plan && dockerfile === null) dockerfile = read(dir, plan.dockerfilePath).slice(0, 6000);

  return {
    verdict,
    summary,
    framework,
    runtime,
    port: plan?.port ?? null,
    facts,
    checks,
    env,
    services,
    questions,
    suggestions,
    volumes: plan?.volumes ?? [],
    versions,
    plan: plan
      ? { runtime: plan.runtime, port: plan.port, notes: plan.notes, dockerfile: dockerfile ?? "", usesRepoDockerfile: plan.dockerfilePath !== GENERATED_DOCKERFILE }
      : null,
    error,
    stats: { files: stats.files, bytes: stats.bytes, truncated: stats.truncated },
  };
}

/** settings.py of a Django project, wherever its settings package is. */
function findSettings(dir: string): string {
  for (const e of list(dir)) if (e.isDirectory() && has(dir, e.name, "settings.py")) return read(dir, `${e.name}/settings.py`);
  return "";
}

const nodeFramework = (pkg: any) => nodeFrameworkName(pkg);
