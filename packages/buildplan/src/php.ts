import fs from "fs";
import path from "path";
import { pickVersion, satisfies } from "./constraint";
import { installAndClean, nodeInstall, nodeIntoStage, nodeVersionChoice, readPackageJson } from "./node";
import type { BuildPlan, Finding, PlanSecret, SiteBuildSettings, Suggestion, VersionChoice } from "./types";
import { GENERATED_DIR, GENERATED_DOCKERFILE, has, read, readJson, sh } from "./util";

// ─── Versions ────────────────────────────────────────────────────────────────

/**
 * PHP versions that still get fixes, lowest first. The planner builds with the lowest one that the project
 * accepts: that is the version its dependencies were most likely written and tested against.
 * Review once a year (8.2 leaves security support at the end of 2026, 8.6 is due in late 2026).
 */
export const PHP_SUPPORTED = ["8.2", "8.3", "8.4", "8.5"];
/** Older versions, used only when the project accepts nothing newer. Newest first. */
export const PHP_OLD = ["8.1", "8.0", "7.4"];
export const PHP_VERSIONS = [...PHP_SUPPORTED, ...PHP_OLD];

export function isExplicitPhp(v: string | null | undefined): v is string {
  return !!v && PHP_VERSIONS.includes(v);
}

interface PhpNeeds {
  constraints: Array<{ constraint: string; from: string }>;
}

/** Every PHP constraint the project states: composer.json, its platform setting, and each locked package. */
function phpNeeds(dir: string): PhpNeeds {
  const composer = readJson(dir, "composer.json") || {};
  const lock = readJson(dir, "composer.lock");
  const out: PhpNeeds["constraints"] = [];
  const req = composer.require?.php;
  if (typeof req === "string") out.push({ constraint: req, from: "composer.json" });
  const platform = composer.config?.platform?.php;
  if (typeof platform === "string" && /^\d+\.\d+/.test(platform)) {
    // Dependencies were resolved as if this were the PHP version, so build with that very version.
    out.push({ constraint: `${platform.match(/^\d+\.\d+/)![0]}.*`, from: "the platform setting in composer.json" });
  }
  for (const p of lock?.packages ?? []) {
    const c = p?.require?.php;
    if (typeof c === "string" && typeof p?.name === "string") out.push({ constraint: c, from: `${p.name} in composer.lock` });
  }
  return { constraints: out };
}

/**
 * The PHP version a build uses. One function, so the project check and the deploy always agree.
 * A version the user picked wins; when it does not satisfy the project, `needed` says which would.
 */
export function resolvePhpVersion(dir: string, explicit?: string | null): VersionChoice {
  const needs = phpNeeds(dir);
  const all = needs.constraints.map((c) => c.constraint);
  const auto = pickVersion(all, PHP_SUPPORTED, PHP_OLD);
  const main = needs.constraints.find((c) => c.from === "composer.json");
  const constraint = main?.constraint;
  if (isExplicitPhp(explicit)) {
    if (needs.constraints.every((c) => satisfies(explicit, c.constraint))) return { version: explicit, source: "your choice", ...(constraint ? { constraint } : {}) };
    return { version: explicit, source: "your choice", ...(auto ? { needed: auto } : {}), ...(constraint ? { constraint } : {}) };
  }
  if (!auto) {
    const newest = PHP_SUPPORTED[PHP_SUPPORTED.length - 1]!;
    return { version: newest, source: `no PHP version Deploy King has matches ${all.join(" and ")}`, ...(constraint ? { constraint } : {}) };
  }
  if (!needs.constraints.length) return { version: "8.3", source: "default (composer.json does not say)" };
  // Say which requirement decided it: composer.json itself, or a locked package that needs more.
  const fromJson = pickVersion(needs.constraints.filter((c) => c.from === "composer.json").map((c) => c.constraint), PHP_SUPPORTED, PHP_OLD);
  const decider = (fromJson !== auto && fromJson ? needs.constraints.find((c) => !satisfies(fromJson, c.constraint)) : null) ?? main ?? needs.constraints[0]!;
  return { version: auto, source: `${decider.from} needs ${decider.constraint}`, ...(constraint ? { constraint } : {}) };
}

// ─── Extensions ──────────────────────────────────────────────────────────────

/** Compiled into the official php images: never installed again. */
const PHP_BUILTIN = new Set(
  "core ctype curl date dom fileinfo filter ftp hash iconv json libxml mbstring mysqlnd openssl pcre pdo pdo_sqlite phar posix random readline reflection session simplexml sodium spl sqlite3 standard tokenizer xml xmlreader xmlwriter zlib argon2".split(" ")
);
const PHP_EXT_ALIAS: Record<string, string> = { "zend-opcache": "opcache", "zend opcache": "opcache", mysql: "mysqli", "pdo-mysql": "pdo_mysql", "pdo-pgsql": "pdo_pgsql" };
/** Development tools that must not end up in a production image. */
const PHP_EXT_SKIP = new Set(["xdebug", "pcov", "blackfire", "xhprof"]);

/** ext-* requirements of composer.json and of every locked package. */
export function composerExtensions(dir: string): string[] {
  const composer = readJson(dir, "composer.json") || {};
  const lock = readJson(dir, "composer.lock");
  const keys = [
    ...Object.keys(composer.require || {}),
    ...(lock?.packages ?? []).flatMap((p: any) => Object.keys(p?.require || {})),
  ];
  const out = new Set<string>();
  for (const k of keys) {
    if (!k.startsWith("ext-")) continue;
    let name = k.slice(4).toLowerCase();
    name = PHP_EXT_ALIAS[name] ?? name;
    if (/^[a-z0-9_]+$/.test(name) && !PHP_BUILTIN.has(name) && !PHP_EXT_SKIP.has(name)) out.add(name);
  }
  return [...out];
}

function extensionList(version: string, wanted: string[]): string[] {
  const set = new Set(wanted.filter((e) => !PHP_BUILTIN.has(e)));
  // From PHP 8.5 OPcache is always part of PHP.
  if (Number(version) >= 8.5) set.delete("opcache");
  return [...set].sort();
}

// ─── Framework facts ─────────────────────────────────────────────────────────

/** KEY=value pairs of a dotenv file (comments and blank lines skipped, quotes removed). */
export function dotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m || out[m[1]!] !== undefined) continue;
    let v = (m[2] ?? "").trim();
    const q = v.match(/^(['"])(.*)\1/);
    v = q ? (q[2] ?? "") : v.replace(/\s+#.*$/, "");
    out[m[1]!] = v;
  }
  return out;
}

/** Text of the PHP files under a folder, for a few simple searches. Bounded so a huge app stays fast. */
function phpSource(dir: string, sub: string, maxFiles = 1500): string {
  const root = path.join(dir, sub);
  const parts: string[] = [];
  let n = 0;
  const walk = (d: string) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (n >= maxFiles) return;
      const p = path.join(d, e.name);
      if (e.isDirectory() && !e.name.startsWith(".")) walk(p);
      else if (e.isFile() && e.name.endsWith(".php")) {
        n++;
        try {
          if (fs.statSync(p).size < 256 * 1024) parts.push(fs.readFileSync(p, "utf8"));
        } catch {}
      }
    }
  };
  walk(root);
  return parts.join("\n");
}

const noComments = (php: string) => php.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*(\/\/|#).*$/gm, "");

export interface LaravelFacts {
  /** DB_CONNECTION from .env.example; Laravel 11+ defaults to sqlite. */
  db: string;
  redis: boolean;
  queue: boolean;
  schedule: boolean;
  assets: boolean;
  horizon: boolean;
}

export function isLaravel(dir: string): boolean {
  const composer = readJson(dir, "composer.json");
  return !!composer && (has(dir, "artisan") || !!composer.require?.["laravel/framework"]);
}

export function laravelFacts(dir: string): LaravelFacts {
  const composer = readJson(dir, "composer.json") || {};
  const req = { ...(composer.require || {}) };
  const env = dotenv(read(dir, ".env.example") || read(dir, ".env.sample"));
  const drivers = ["CACHE_STORE", "CACHE_DRIVER", "QUEUE_CONNECTION", "SESSION_DRIVER", "BROADCAST_CONNECTION", "BROADCAST_DRIVER"].map((k) => (env[k] ?? "").toLowerCase());
  const horizon = !!req["laravel/horizon"];
  const redis = horizon || !!req["predis/predis"] || drivers.includes("redis");
  const app = noComments(phpSource(dir, "app"));
  const queue = horizon || /\bShouldQueue\b/.test(app) || /\bdispatch\s*\(|::dispatch\s*\(/.test(app);
  const schedules = noComments(read(dir, "routes/console.php") + "\n" + read(dir, "bootstrap/app.php") + "\n" + read(dir, "app/Console/Kernel.php"));
  const schedule = /Schedule::\w+\(|\$schedule->\w+\(|->withSchedule\(/.test(schedules);
  const pkg = has(dir, "package.json") ? readJson(dir, "package.json") : null;
  const assets = !!pkg?.scripts?.build;
  const defaultDb = Number(String(req["laravel/framework"] ?? "").match(/(\d+)/)?.[1] ?? 11) >= 11 ? "sqlite" : "mysql";
  return { db: (env.DB_CONNECTION || defaultDb).toLowerCase(), redis, queue, schedule, assets, horizon };
}

export function phpFrameworkName(dir: string): string | null {
  const composer = readJson(dir, "composer.json");
  const req = { ...(composer?.require || {}) };
  if (isLaravel(dir)) return "Laravel";
  if (req["symfony/framework-bundle"]) return "Symfony";
  if (isWordPress(dir)) return "WordPress";
  return null;
}

export function isWordPress(dir: string): boolean {
  return has(dir, "wp-content") && (has(dir, "wp-config-sample.php") || has(dir, "wp-config.php") || has(dir, "wp-includes") || has(dir, "wp-content", "themes") || has(dir, "wp-content", "plugins"));
}

// ─── Shared pieces of a PHP image ────────────────────────────────────────────

const APACHE_PROXY_CONF = `# Written by Deploy King.
# Behind the proxy every request arrives over plain HTTP. Tell PHP when the visitor used HTTPS,
# so frameworks build https:// links, and log the visitor's address instead of the proxy's.
SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on
RemoteIPHeader X-Forwarded-For
RemoteIPInternalProxy 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16
ServerName localhost
ServerTokens Prod
ServerSignature Off
`;

const PHP_INI = `; Written by Deploy King.
expose_php = Off
; The app's variables come as environment variables: put them in $_ENV too (Symfony reads APP_ENV there).
variables_order = "EGPCS"
memory_limit = 256M
upload_max_filesize = 64M
post_max_size = 64M
max_execution_time = 60
opcache.enable = 1
opcache.memory_consumption = 128
opcache.max_accelerated_files = 20000
; The code never changes inside an image, so files are not checked for changes.
opcache.validate_timestamps = 0
`;

/**
 * The PHP base stage: Apache, the extensions and the server settings. It depends only on the PHP version
 * and the extension list, so Docker's layer cache shares it between deploys and between apps.
 */
function phpBase(version: string, extensions: string[], docroot: string | null, image = `php:${version}-apache`): string[] {
  return [
    `FROM ${image} AS base`,
    ...(extensions.length
      ? [
          // install-php-extensions picks the system libraries each extension needs and removes the build tools again.
          "COPY --from=mlocati/php-extension-installer:2 /usr/bin/install-php-extensions /usr/local/bin/",
          `RUN install-php-extensions ${extensions.join(" ")}`,
        ]
      : []),
    "RUN a2enmod rewrite remoteip headers",
    `RUN ${sh('cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini"')}`,
    `COPY ${GENERATED_DIR}/php.ini /usr/local/etc/php/conf.d/zz-deploy-king.ini`,
    `COPY ${GENERATED_DIR}/apache.conf /etc/apache2/conf-enabled/zz-deploy-king.conf`,
    ...(docroot
      ? [
          `ENV APACHE_DOCUMENT_ROOT=${docroot}`,
          `RUN ${sh(
            "sed -ri -e 's!/var/www/html!${APACHE_DOCUMENT_ROOT}!g' /etc/apache2/sites-available/*.conf && sed -ri -e 's!/var/www/!${APACHE_DOCUMENT_ROOT}!g' /etc/apache2/apache2.conf /etc/apache2/conf-available/*.conf"
          )}`,
        ]
      : []),
  ];
}

const baseFiles = (): Record<string, string> => ({ [`${GENERATED_DIR}/php.ini`]: PHP_INI, [`${GENERATED_DIR}/apache.conf`]: APACHE_PROXY_CONF });

function composerSteps(dir: string, flags: string): string[] {
  const lock = has(dir, "composer.lock");
  return [
    "RUN apt-get update && apt-get install -y --no-install-recommends git unzip && rm -rf /var/lib/apt/lists/*",
    "COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer",
    "ENV COMPOSER_ALLOW_SUPERUSER=1 COMPOSER_NO_INTERACTION=1",
    `COPY composer.json${lock ? " composer.lock" : ""} ./`,
    // Dependencies first and without the code, so this layer is reused while only the code changes.
    `RUN composer install --no-dev --prefer-dist --no-progress --no-scripts --no-autoloader${flags} && rm -rf /root/.composer/cache /root/.cache/composer`,
  ];
}

/** Front-end assets (Vite, Mix, Encore) built inside the PHP stage, where vendor/ exists for plugins that read it. */
function assetSteps(dir: string, site: SiteBuildSettings): { before: string[]; after: string[]; node: string } | null {
  const pkg = has(dir, "package.json") ? readPackageJson(dir) : null;
  if (!pkg?.scripts?.build) return null;
  const node = nodeVersionChoice(pkg, site.nodeVersion).version;
  const pm = nodeInstall(dir);
  if (pm.pm === "bun") return null;
  return {
    node,
    before: [...nodeIntoStage(node), ...pm.setup, `COPY ${pm.manifests.join(" ")} ./`, installAndClean(pm.install)],
    after: [`RUN ${sh(`${pm.run("build")} && rm -rf node_modules`)}`],
  };
}

function versionChecks(choice: VersionChoice): Finding[] {
  const out: Finding[] = [];
  if (choice.needed) {
    out.push({
      id: "php-version",
      level: "bad",
      title: `PHP ${choice.version} does not meet this project's needs`,
      detail: `You chose PHP ${choice.version}, but the project needs ${choice.constraint ?? `PHP ${choice.needed}`}. Choose PHP ${choice.needed}, or let Deploy King pick the version.`,
    });
  } else if (PHP_OLD.includes(choice.version)) {
    out.push({ id: "php-version", level: "warn", title: `PHP ${choice.version} no longer gets security fixes`, detail: `The project accepts nothing newer (${choice.constraint ?? "composer.json"}). Plan an upgrade.` });
  } else if (choice.source.startsWith("no PHP version")) {
    out.push({ id: "php-version", level: "warn", title: `Building with PHP ${choice.version}`, detail: `${choice.source.replace(/^no/, "No")}. The build may fail.` });
  } else {
    out.push({ id: "php-version", level: "ok", title: `PHP ${choice.version}`, detail: choice.source === "your choice" ? "You chose this version." : `Chosen because ${choice.source}.` });
  }
  return out;
}

function lockCheck(dir: string): Finding[] {
  if (!has(dir, "composer.json") || has(dir, "composer.lock")) return [];
  return [{ id: "composer-lock", level: "warn", title: "No composer.lock", detail: "Composer picks the dependency versions on every build, so two deploys of the same commit can differ. Commit composer.lock to make builds repeatable." }];
}

// ─── Laravel ─────────────────────────────────────────────────────────────────

const LARAVEL_START = `#!/bin/sh
# Written by Deploy King: prepares a Laravel app, then starts the command (Apache for the web container).
set -e
cd /var/www/html

# SQLite (Laravel's default) keeps its file in storage/, which is a volume, so the data survives deploys.
if [ -n "\${DB_CONNECTION:-}" ] && [ "$DB_CONNECTION" != "sqlite" ] && [ "\${DB_DATABASE:-}" = "$DK_SQLITE_DEFAULT" ]; then
  unset DB_DATABASE
fi
if [ "\${DB_CONNECTION:-sqlite}" = "sqlite" ] && [ -n "\${DB_DATABASE:-}" ] && [ "$DB_DATABASE" != ":memory:" ]; then
  mkdir -p "$(dirname "$DB_DATABASE")"
  [ -e "$DB_DATABASE" ] || touch "$DB_DATABASE"
fi
mkdir -p storage/app/public storage/framework/cache/data storage/framework/sessions storage/framework/views storage/logs bootstrap/cache

if [ "\${1:-}" = "apache2-foreground" ]; then
  if [ -z "\${APP_KEY:-}" ]; then
    echo "APP_KEY is not set. Add it in the app's variables (Deploy King normally makes one for you)." >&2
  fi
  if [ "\${MIGRATE_ON_START:-true}" != "false" ]; then
    echo "Running php artisan migrate --force (set MIGRATE_ON_START=false to turn this off)"
    php artisan migrate --force
  fi
  php artisan optimize || echo "php artisan optimize failed: the app runs without cached config and routes" >&2
  chown -R www-data:www-data storage bootstrap/cache
  exec docker-php-entrypoint "$@"
fi

# Workers and other commands run as www-data, like the web server's own processes.
chown -R www-data:www-data storage bootstrap/cache
if command -v setpriv >/dev/null 2>&1; then
  exec setpriv --reuid=www-data --regid=www-data --init-groups "$@"
fi
exec "$@"
`;

const LARAVEL_SQLITE = "/var/www/html/storage/database/database.sqlite";

function planLaravel(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  const facts = laravelFacts(dir);
  const choice = resolvePhpVersion(dir, site.phpVersion);
  const version = choice.version;
  const extensions = extensionList(version, [
    // What Laravel and its usual packages need in practice, on top of composer's ext-* requirements.
    "bcmath", "exif", "gd", "intl", "opcache", "pcntl", "pdo_mysql", "pdo_pgsql", "zip",
    ...(facts.redis ? ["redis"] : []),
    ...composerExtensions(dir),
  ]);
  const assets = assetSteps(dir, site);
  notes.push(
    `Laravel on PHP ${version} with Apache (${choice.source}), extensions: ${extensions.join(", ")}` +
      `${assets ? `, front-end assets built with Node.js ${assets.node}` : ""}, document root public/`
  );

  const dockerfile = [
    ...phpBase(version, extensions, "/var/www/html/public"),
    "",
    "FROM base AS build",
    "WORKDIR /var/www/html",
    ...composerSteps(dir, ""),
    ...(assets?.before ?? []),
    "COPY . .",
    `RUN rm -rf ${GENERATED_DIR} ${GENERATED_DOCKERFILE} && composer dump-autoload --optimize --no-dev`,
    ...(site.buildCommand ? [`RUN ${sh(site.buildCommand)}`] : []),
    ...(assets?.after ?? []),
    `RUN ${sh("mkdir -p storage/app/public storage/framework/cache/data storage/framework/sessions storage/framework/views storage/logs bootstrap/cache && ( [ -e public/storage ] || ln -s ../storage/app/public public/storage )")}`,
    "",
    "FROM base",
    "WORKDIR /var/www/html",
    "COPY --from=build /var/www/html /var/www/html",
    `COPY ${GENERATED_DIR}/start.sh /usr/local/bin/dk-laravel-start`,
    "RUN chmod 755 /usr/local/bin/dk-laravel-start && chown -R www-data:www-data storage bootstrap/cache",
    `ENV APP_ENV=production APP_DEBUG=false LOG_CHANNEL=stderr DB_DATABASE=${LARAVEL_SQLITE} DK_SQLITE_DEFAULT=${LARAVEL_SQLITE}`,
    "EXPOSE 80",
    'ENTRYPOINT ["dk-laravel-start"]',
    'CMD ["apache2-foreground"]',
    "",
  ].join("\n");

  const checks: Finding[] = [...versionChecks(choice), ...lockCheck(dir)];
  checks.push({
    id: "laravel-runtime",
    level: "ok",
    title: "Laravel runs in production mode",
    detail: `APP_ENV=production, APP_DEBUG=false, logs go to the Logs tab. At each start: php artisan migrate --force (turn off with MIGRATE_ON_START=false), then php artisan optimize.`,
  });
  checks.push({
    id: "laravel-storage",
    level: "ok",
    title: "storage/ is kept on a volume",
    detail: facts.db === "sqlite" ? `Uploads, logs and the SQLite database (storage/database/database.sqlite) survive every deploy.` : "Uploads and files in storage/ survive every deploy.",
  });
  const suggestions: Suggestion[] = [];
  if (facts.queue) {
    suggestions.push(
      facts.horizon
        ? { kind: "worker", name: "horizon", command: "php artisan horizon", why: "The app uses Laravel Horizon to run queued jobs." }
        : { kind: "worker", name: "queue", command: "php artisan queue:work --tries=3 --max-time=3600", why: "The app queues jobs (ShouldQueue or dispatch). Without a worker they are never run." }
    );
  }
  if (facts.schedule) {
    suggestions.push({ kind: "job", name: "scheduler", command: "php artisan schedule:run", schedule: "* * * * *", why: "The app has scheduled tasks. Laravel's scheduler must run every minute." });
  }
  const secrets: PlanSecret[] = [{ key: "APP_KEY", generator: "laravel", why: "Laravel encrypts cookies and sessions with it." }];

  return {
    runtime: "php",
    framework: "Laravel",
    port: 80,
    dockerfilePath: GENERATED_DOCKERFILE,
    dockerfile,
    notes,
    files: { ...baseFiles(), [`${GENERATED_DIR}/start.sh`]: LARAVEL_START },
    volumes: [{ name: "storage", mountPath: "/var/www/html/storage", why: "Laravel's storage/ folder: uploads, logs and the SQLite database" }],
    secrets,
    appUrlVars: ["APP_URL"],
    env: { APP_ENV: "production", APP_DEBUG: "false", LOG_CHANNEL: "stderr", DB_DATABASE: LARAVEL_SQLITE },
    checks,
    suggestions,
    versions: { php: choice, ...(assets ? { node: { version: assets.node, source: "front-end assets" } } : {}) },
  };
}

// ─── Symfony ─────────────────────────────────────────────────────────────────

const SYMFONY_START = `#!/bin/sh
# Written by Deploy King: prepares a Symfony app, then starts Apache.
set -e
cd /var/www/html
mkdir -p var
if [ "\${1:-}" = "apache2-foreground" ]; then
  if [ -n "\${DATABASE_URL:-}" ] && [ "\${MIGRATE_ON_START:-true}" != "false" ] && [ -d vendor/doctrine/doctrine-migrations-bundle ]; then
    echo "Running doctrine:migrations:migrate (set MIGRATE_ON_START=false to turn this off)"
    php bin/console doctrine:migrations:migrate --no-interaction --allow-no-migration
  fi
  php bin/console cache:warmup || echo "cache:warmup failed" >&2
fi
chown -R www-data:www-data var
exec docker-php-entrypoint "$@"
`;

function planSymfony(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  const choice = resolvePhpVersion(dir, site.phpVersion);
  const composer = readJson(dir, "composer.json") || {};
  const req = { ...(composer.require || {}) };
  const doctrine = !!req["doctrine/orm"] || !!req["doctrine/doctrine-bundle"];
  const extensions = extensionList(choice.version, ["intl", "opcache", "zip", ...(doctrine ? ["pdo_mysql", "pdo_pgsql"] : []), ...composerExtensions(dir)]);
  const assets = assetSteps(dir, site);
  const assetMapper = !!req["symfony/asset-mapper"];
  notes.push(`Symfony on PHP ${choice.version} with Apache (${choice.source}), extensions: ${extensions.join(", ") || "none extra"}, document root public/`);
  const dockerfile = [
    ...phpBase(choice.version, extensions, "/var/www/html/public"),
    "",
    "FROM base AS build",
    "WORKDIR /var/www/html",
    "ENV APP_ENV=prod APP_DEBUG=0",
    ...composerSteps(dir, ""),
    ...(assets?.before ?? []),
    "COPY . .",
    `RUN rm -rf ${GENERATED_DIR} ${GENERATED_DOCKERFILE} && composer dump-autoload --optimize --classmap-authoritative --no-dev`,
    `RUN ${sh("composer run-script --no-dev post-install-cmd || echo 'post-install scripts failed; they run again at start'")}`,
    ...(assetMapper ? [`RUN ${sh("php bin/console asset-map:compile || true")}`] : []),
    ...(site.buildCommand ? [`RUN ${sh(site.buildCommand)}`] : []),
    ...(assets?.after ?? []),
    "",
    "FROM base",
    "WORKDIR /var/www/html",
    "COPY --from=build /var/www/html /var/www/html",
    `COPY ${GENERATED_DIR}/start.sh /usr/local/bin/dk-symfony-start`,
    "RUN chmod 755 /usr/local/bin/dk-symfony-start && mkdir -p var && chown -R www-data:www-data var",
    "ENV APP_ENV=prod APP_DEBUG=0",
    "EXPOSE 80",
    'ENTRYPOINT ["dk-symfony-start"]',
    'CMD ["apache2-foreground"]',
    "",
  ].join("\n");
  return {
    runtime: "php",
    framework: "Symfony",
    port: 80,
    dockerfilePath: GENERATED_DOCKERFILE,
    dockerfile,
    notes,
    files: { ...baseFiles(), [`${GENERATED_DIR}/start.sh`]: SYMFONY_START },
    secrets: [{ key: "APP_SECRET", generator: "hex", why: "Symfony signs cookies and CSRF tokens with it." }],
    env: { APP_ENV: "prod", APP_DEBUG: "0" },
    checks: [...versionChecks(choice), ...lockCheck(dir)],
    versions: { php: choice },
  };
}

// ─── WordPress ───────────────────────────────────────────────────────────────

const WP_SALTS = ["AUTH_KEY", "SECURE_AUTH_KEY", "LOGGED_IN_KEY", "NONCE_KEY", "AUTH_SALT", "SECURE_AUTH_SALT", "LOGGED_IN_SALT", "NONCE_SALT"];

/**
 * WordPress from a repository: the official wordpress image brings WordPress itself; the repository's
 * wp-content (themes, plugins) is copied in. Settings come from WORDPRESS_* variables.
 */
function planWordPress(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  const tagVersion = isExplicitPhp(site.phpVersion) && ["8.2", "8.3", "8.4"].includes(site.phpVersion) ? site.phpVersion : "8.3";
  const core = read(dir, "wp-includes/version.php").match(/\$wp_version\s*=\s*'([^']+)'/)?.[1];
  notes.push(`WordPress (official image, PHP ${tagVersion}) with this repository's wp-content`);
  const dockerfile = [
    `FROM wordpress:php${tagVersion}-apache`,
    // The image copies WordPress from /usr/src/wordpress into the web root when a container starts.
    "COPY --chown=www-data:www-data wp-content/ /usr/src/wordpress/wp-content/",
    `RUN rm -rf /usr/src/wordpress/wp-content/uploads`,
    "EXPOSE 80",
    "",
  ].join("\n");
  const checks: Finding[] = [
    { id: "wp-core", level: "info", title: "WordPress itself comes from the official image", detail: `Themes and plugins come from this repository's wp-content.${core ? ` The repository has WordPress ${core}; the image has the newest release.` : ""} Plugins installed in the admin are lost on the next deploy: commit them instead.` },
    { id: "wp-uploads", level: "ok", title: "Uploads are kept on a volume", detail: "wp-content/uploads survives every deploy." },
  ];
  if (has(dir, "wp-config.php")) checks.push({ id: "wp-config", level: "warn", title: "wp-config.php is not used", detail: "Settings come from the WORDPRESS_DB_HOST, WORDPRESS_DB_USER, WORDPRESS_DB_PASSWORD and WORDPRESS_DB_NAME variables. Move anything else into WORDPRESS_CONFIG_EXTRA." });
  return {
    runtime: "php",
    framework: "WordPress",
    port: 80,
    dockerfilePath: GENERATED_DOCKERFILE,
    dockerfile,
    notes,
    volumes: [{ name: "uploads", mountPath: "/var/www/html/wp-content/uploads", why: "Media uploaded in WordPress" }],
    requiredVars: [
      { key: "WORDPRESS_DB_HOST", why: "The MySQL or MariaDB server, e.g. mysql.example.com:3306" },
      { key: "WORDPRESS_DB_USER", why: "Database user" },
      { key: "WORDPRESS_DB_PASSWORD", why: "Database password" },
      { key: "WORDPRESS_DB_NAME", why: "Database name" },
    ],
    secrets: WP_SALTS.map((k) => ({ key: `WORDPRESS_${k}`, generator: "hex" as const, why: "Keeps people signed in across deploys." })),
    checks,
    versions: { php: { version: tagVersion, source: "the official WordPress image" } },
  };
}

// ─── Plain PHP ───────────────────────────────────────────────────────────────

function planPlainPhp(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  const choice = resolvePhpVersion(dir, site.phpVersion);
  const composer = has(dir, "composer.json");
  const publicRoot = !has(dir, "index.php") && has(dir, "public", "index.php");
  const extensions = extensionList(choice.version, ["mysqli", "pdo_mysql", "opcache", ...composerExtensions(dir)]);
  notes.push(`PHP ${choice.version} on Apache (${choice.source})${composer ? ", composer install" : ""}${publicRoot ? ", document root: public/" : ""}`);
  const dockerfile = [
    ...phpBase(choice.version, extensions, publicRoot ? "/var/www/html/public" : null),
    "WORKDIR /var/www/html",
    ...(composer ? composerSteps(dir, "") : []),
    "COPY . /var/www/html/",
    `RUN rm -rf ${GENERATED_DIR} ${GENERATED_DOCKERFILE}`,
    ...(composer ? ["RUN composer dump-autoload --optimize --no-dev"] : []),
    ...(site.buildCommand ? [`RUN ${sh(site.buildCommand)}`] : []),
    "RUN chown -R www-data:www-data /var/www/html",
    "EXPOSE 80",
    "",
  ].join("\n");
  return {
    runtime: "php",
    port: 80,
    dockerfilePath: GENERATED_DOCKERFILE,
    dockerfile,
    notes,
    files: baseFiles(),
    checks: [...versionChecks(choice), ...lockCheck(dir)],
    versions: { php: choice },
  };
}

export function planPhp(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  if (isLaravel(dir)) return planLaravel(dir, site, notes);
  const fw = phpFrameworkName(dir);
  if (fw === "Symfony") return planSymfony(dir, site, notes);
  if (fw === "WordPress") return planWordPress(dir, site, notes);
  return planPlainPhp(dir, site, notes);
}

