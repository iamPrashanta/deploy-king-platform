import { pickVersion } from "./constraint";
import { NODE_VERSIONS } from "./node";
import { PHP_OLD, PHP_SUPPORTED } from "./php";

/**
 * Failures that explain themselves. Given the error of a failed deploy and the end of its log, finds a
 * known cause and says, in one plain sentence, what went wrong and what to change. When one answer of
 * the user can fix it (another PHP or Node.js version), `fix` says which, so the deploy can ask.
 */

export type FailureFix = { kind: "php-version"; version: string } | { kind: "node-version"; version: string } | { kind: "memory" };

export interface Explanation {
  /** Stable name of the cause, for tests and the activity log. */
  cause: string;
  /** One sentence: what went wrong, and what to change. */
  sentence: string;
  fix?: FailureFix;
}

export interface FailureContext {
  /** Where it failed. */
  stage: "build" | "start";
  /** The deploy's error message. */
  message: string;
  /** The end of the deploy log (build output, the app's last output). */
  log?: string;
  /** Versions the build used. */
  php?: string | null;
  node?: string | null;
  port?: number | null;
}

type Rule = (text: string, ctx: FailureContext) => Explanation | null;

const first = (text: string, re: RegExp) => text.match(re);

const LOCKFILES: Array<[RegExp, string, string]> = [
  [/`npm ci` can only install packages when your package\.json and package-lock\.json[^\n]* are in sync|npm ci.*?package-lock\.json.*?in sync/i, "package-lock.json", "npm install"],
  [/ERR_PNPM_OUTDATED_LOCKFILE|Cannot install with "frozen-lockfile" because pnpm-lock\.yaml is not up to date/i, "pnpm-lock.yaml", "pnpm install"],
  [/Your lockfile needs to be updated, but yarn was run with `--frozen-lockfile`|YN0028|lockfile would have been modified by this install/i, "yarn.lock", "yarn install"],
  [/lockfile had changes, but lockfile is frozen/i, "bun.lock", "bun install"],
  [/lock file is not up to date with the latest changes in composer\.json|lock file is not up to date/i, "composer.lock", "composer update"],
  [/The lockfile at `uv\.lock` needs to be updated/i, "uv.lock", "uv lock"],
  [/pyproject\.toml changed significantly since poetry\.lock was last generated/i, "poetry.lock", "poetry lock"],
  [/the lock file .*Cargo\.lock needs to be updated but --locked was passed/i, "Cargo.lock", "cargo update"],
  [/Gemfile\.lock.*(?:frozen|deployment)|The gemspecs for path gems changed|You are trying to install in deployment mode after changing your Gemfile/i, "Gemfile.lock", "bundle install"],
];

const RULES: Rule[] = [
  // ── PHP ──
  (text, ctx) => {
    const m =
      first(text, /requires php ([^\s]+(?: [<>=|][^\s]*)*) but your php version \(([\d.]+)\)/i) ??
      first(text, /Your Composer dependencies require a PHP version "([^"]+)"[^\n]*You are running ([\d.]+)/i) ??
      first(text, /requires php ([^\s]+) -> your php version \(([\d.]+)\)/i);
    if (!m) return null;
    const want = m[1]!.replace(/[",]+$/, "");
    const have = m[2]!.match(/^\d+\.\d+/)?.[0] ?? ctx.php ?? "";
    const v = pickVersion([want], PHP_SUPPORTED, PHP_OLD);
    return {
      cause: "php-version",
      sentence: v
        ? `This project needs PHP ${v} (it asks for ${want}), but the build used PHP ${have}. Build with PHP ${v}.`
        : `This project asks for PHP ${want}, which Deploy King cannot build with yet.`,
      ...(v && v !== have ? { fix: { kind: "php-version" as const, version: v } } : {}),
    };
  },
  (text) => {
    const m =
      first(text, /requires ext-([a-z0-9_]+) \S* -> it is missing from your system/i) ??
      first(text, /the requested PHP extension ([a-z0-9_]+) is missing from your system/i) ??
      first(text, /require the following PHP extensions to be installed: ([a-z0-9_]+)/i) ??
      first(text, /Call to undefined function (?:imagecreatetruecolor|gd_info)\(/i);
    if (!m) return null;
    const ext = m[1] ?? "gd";
    return { cause: "php-extension", sentence: `The PHP extension ${ext} is missing. Add "ext-${ext}": "*" to "require" in composer.json, commit it, and deploy again: the build then installs it.` };
  },
  (text) => {
    const m = first(text, /requires ([\w.-]+\/[\w.-]+) [^\n]*?these were not loaded, because they are affected by security advisories/);
    return m
      ? { cause: "security-advisory", sentence: `Composer refused every allowed version of ${m[1]} because they have known security problems. Update ${m[1]} in composer.json to a fixed version (or commit a composer.lock to install exact versions), then deploy again.` }
      : null;
  },
  (text) =>
    /No application encryption key has been specified|MissingAppKeyException/.test(text)
      ? { cause: "laravel-app-key", sentence: "APP_KEY is not set. Add it in the app's variables (the Generate button makes one) and restart the app." }
      : null,
  // ── Lockfiles ──
  (text) => {
    for (const [re, file, cmd] of LOCKFILES) {
      if (re.test(text)) return { cause: "lockfile", sentence: `${file} does not match the project's dependencies. Run ${cmd} on your computer, commit the updated ${file}, and deploy again.` };
    }
    return null;
  },
  // ── Node.js version ──
  (text, ctx) => {
    if (/ERR_OSSL_EVP_UNSUPPORTED|digital envelope routines::unsupported/.test(text)) {
      return { cause: "node-version", sentence: "This is an older webpack build that needs Node.js 16. Build with Node.js 16, or update webpack (react-scripts 5 or later).", fix: { kind: "node-version", version: "16" } };
    }
    if (/EBADENGINE|engine "node" is incompatible|Unsupported engine|The engine "node" is incompatible|requires? (?:a )?Node(?:\.js)? (?:version )?[>=^~]/i.test(text)) {
      const want = text.match(/(?:Required|wanted|Expected version)[^\n]*?"?node"?\s*[:=]?\s*"?[^"\d]*(\d{2})/i)?.[1];
      const v = want && NODE_VERSIONS.includes(want) && want !== ctx.node ? want : ctx.node === "20" ? "22" : "20";
      return { cause: "node-version", sentence: `A dependency does not support Node.js ${ctx.node ?? "this version"}. Build with Node.js ${v}, or set "engines" in package.json.`, fix: { kind: "node-version", version: v } };
    }
    return null;
  },
  // ── Memory and disk ──
  (text, ctx) => {
    const oom = /JavaScript heap out of memory|Allocation failed - JavaScript heap|java\.lang\.OutOfMemoryError|MemoryError|Cannot allocate memory|fatal error: runtime: out of memory|signal: killed|returned a non-zero code: 137|exit code 137|killed for using too much memory/i.test(text);
    if (!oom) return null;
    return ctx.stage === "build"
      ? { cause: "memory-build", sentence: "The build ran out of memory. Add swap space to the server or use one with more memory, then deploy again." }
      : { cause: "memory", sentence: "The app ran out of memory and was stopped. Give it a higher memory limit in Settings.", fix: { kind: "memory" } };
  },
  (text) => (/no space left on device/i.test(text) ? { cause: "disk", sentence: "The server's disk is full. Free some space (Cleanup removes old images and build cache), then deploy again." } : null),
  // ── Downloads ──
  (text) =>
    /toomanyrequests|You have reached your (?:unauthenticated )?pull rate limit/i.test(text)
      ? { cause: "registry-limit", sentence: "Docker Hub refused to send a base image because this server downloaded too many. Wait an hour and deploy again." }
      : null,
  (text) =>
    /Could not resolve host|getaddrinfo (?:ENOTFOUND|EAI_AGAIN)|Temporary failure in name resolution|network is unreachable|ETIMEDOUT .*registry/i.test(text)
      ? { cause: "network", sentence: "The build could not download its dependencies: the server could not reach the internet. Check its DNS and firewall, then deploy again." }
      : null,
  (text) => {
    const m = first(text, /No matching distribution found for ([A-Za-z0-9_.\-[\]]+)/);
    return m ? { cause: "python-package", sentence: `pip found no version of ${m[1]} for this Python version. Check the version in requirements.txt, or name the Python version in .python-version.` } : null;
  },
  // ── Code ──
  (text) => {
    const m = first(text, /Module not found: (?:Error: )?Can't resolve '([^']+)'/);
    return m ? { cause: "missing-import", sentence: `The code imports ${m[1]}, which is not there. Add the package to package.json, or check the import's spelling and letter case (Linux tells "Header" and "header" apart).` } : null;
  },
  (text) => (/error TS\d{4}:/.test(text) ? { cause: "typescript", sentence: "The build stopped on TypeScript errors. Run the build on your computer to see them, fix them, and deploy again." } : null),
  (text) => {
    const m = first(text, /Missing script: "?([\w:-]+)"?/);
    return m ? { cause: "missing-script", sentence: `package.json has no "${m[1]}" script. Add it, or set the build and start commands in the app's settings.` } : null;
  },
  // ── Start ──
  (text) => {
    const m = first(text, /Error: Cannot find module '([^']+)'/);
    return m && /^\/|^\.\//.test(m[1]!)
      ? { cause: "start-file", sentence: `The start command runs ${m[1]}, which does not exist. Check that the build makes it, or set the right start command in Settings.` }
      : m
        ? { cause: "missing-package", sentence: `The package ${m[1]} is not installed. Add it to "dependencies" in package.json.` }
        : null;
  },
  (text) => {
    const m = first(text, /ModuleNotFoundError: No module named '([^']+)'/);
    return m ? { cause: "python-module", sentence: `The Python package for ${m[1]} is not installed. Add it to requirements.txt (or pyproject.toml).` } : null;
  },
  (text) =>
    /DisallowedHost|Invalid HTTP_HOST header/.test(text)
      ? { cause: "django-hosts", sentence: "Django refuses the app's address. Add the domain to ALLOWED_HOSTS (often through a variable such as DJANGO_ALLOWED_HOSTS)." }
      : null,
  (text) => {
    const m =
      first(text, /SQLSTATE\[HY000\] \[2002\] (Connection refused|No such file or directory)/) ??
      first(text, /connect ECONNREFUSED (127\.0\.0\.1|::1|localhost):(\d+)/) ??
      first(text, /could not connect to server|connection to server at "(localhost|127\.0\.0\.1)"[^\n]*refused|Can't connect to (?:local )?MySQL server/i);
    return m
      ? { cause: "database", sentence: "The app cannot reach its database. Set the database variables to a server it can reach: 127.0.0.1 and localhost mean the app's own container." }
      : null;
  },
  (text, ctx) =>
    /listening on 127\.0\.0\.1|only accepts connections from inside the container/.test(text)
      ? { cause: "loopback", sentence: `The app listens on 127.0.0.1, so nothing outside its container can reach it. Make it listen on 0.0.0.0 (for many frameworks: HOST=0.0.0.0)${ctx.port ? ` and port ${ctx.port}` : ""}.` }
      : null,
  (text) => {
    const m = first(text, /Nothing is listening on port (\d+); the app is listening on ([\d, ]+)/);
    return m ? { cause: "port", sentence: `The app listens on port ${m[2]!.trim()}, not ${m[1]}. Make it use $PORT, or set the port to ${m[2]!.split(",")[0]!.trim()} in Settings.` } : null;
  },
  (text, ctx) =>
    /Health check timed out/.test(text)
      ? { cause: "health", sentence: `Nothing answered on port ${ctx.port ?? "the app's port"} in time. The app must listen on 0.0.0.0 and on the port in $PORT, or set the port it uses in Settings.` }
      : null,
  (text) => {
    const m = first(text, /The app exited (?:during startup|right after its first health check) \(exit code 0\)/);
    return m ? { cause: "exited", sentence: "The app's process finished by itself. A web app must keep running: check the start command starts a server, not a one-off script." } : null;
  },
  (text) =>
    /Could not work out how to start|Could not detect what kind of project/.test(text)
      ? { cause: "start-command", sentence: "Deploy King could not tell how to start this app. Set a start command in the build settings, or add a Dockerfile." }
      : null,
];

/** The known cause of a failed deploy, or null when none matches. */
export function explainFailure(ctx: FailureContext): Explanation | null {
  // The error message is the most specific; then the log, newest part first.
  const texts = [ctx.message, (ctx.log ?? "").slice(-30_000)];
  for (const text of texts) {
    if (!text) continue;
    for (const rule of RULES) {
      const e = rule(text, ctx);
      if (e) return e;
    }
  }
  return null;
}
