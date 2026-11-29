import path from "path";
import { nodeInstall, nodeIntoStage, nodeVersionChoice, readPackageJson } from "./node";
import type { BuildPlan, Finding, Suggestion, SiteBuildSettings, VersionChoice } from "./types";
import { GENERATED_DIR, GENERATED_DOCKERFILE, findFiles, has, list, procfileWeb, read, sh, shq, validPort } from "./util";

// ─── Go ──────────────────────────────────────────────────────────────────────

export function goFrameworkName(dir: string): string | null {
  const mod = read(dir, "go.mod");
  if (mod.includes("github.com/gin-gonic/gin")) return "Gin";
  if (mod.includes("github.com/labstack/echo")) return "Echo";
  if (mod.includes("github.com/gofiber/fiber")) return "Fiber";
  if (mod.includes("github.com/go-chi/chi")) return "chi";
  if (mod.includes("github.com/gorilla/mux")) return "Gorilla";
  return null;
}

/** The package to build: the module root when it is package main, else the one main package under cmd/. */
function goMainPackage(dir: string): string {
  const rootMain = list(dir).some((e) => e.isFile() && e.name.endsWith(".go") && !e.name.endsWith("_test.go") && /^package main\b/m.test(read(dir, e.name, 256 * 1024)));
  if (rootMain) return ".";
  const cmds = list(dir, "cmd").filter((e) => e.isDirectory()).map((e) => e.name);
  const pick = cmds.find((c) => /^(server|api|web|app)$/.test(c)) ?? (cmds.length === 1 ? cmds[0] : cmds[0]);
  return pick ? `./cmd/${pick}` : ".";
}

export function planGo(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  const port = validPort(site.port) ?? 8080;
  const gomod = read(dir, "go.mod");
  const m = gomod.match(/^go\s+(\d+\.\d+)/m);
  const version = m?.[1] ?? "1.24";
  const pkg = goMainPackage(dir);
  // A C SQLite driver needs cgo; everything else is built as a static binary.
  const cgo = gomod.includes("github.com/mattn/go-sqlite3");
  notes.push(`Go ${version}, builds ${pkg}${cgo ? " with cgo (SQLite)" : ", static binary"} on Alpine`);
  const dockerfile = [
    `FROM golang:${version}-alpine AS build`,
    ...(cgo ? ["RUN apk add --no-cache build-base"] : []),
    "WORKDIR /src",
    "COPY go.mod go.sum* ./",
    "RUN go mod download",
    "COPY . .",
    `RUN ${sh(site.buildCommand || `CGO_ENABLED=${cgo ? 1 : 0} go build -trimpath -ldflags='-s -w' -o /out/app ${pkg}`)}`,
    "",
    "FROM alpine:3.22",
    "RUN apk add --no-cache ca-certificates tzdata",
    "WORKDIR /app",
    "COPY --from=build /out/app /app/app",
    "USER nobody",
    `ENV PORT=${port}`,
    `EXPOSE ${port}`,
    site.startCommand ? `CMD ${sh(site.startCommand)}` : 'CMD ["/app/app"]',
    "",
  ].join("\n");
  const fw = goFrameworkName(dir);
  return { runtime: "go", port, dockerfilePath: GENERATED_DOCKERFILE, dockerfile, notes, ...(fw ? { framework: fw } : {}), versions: { go: { version, source: m ? "go.mod" : "default" } } };
}

// ─── Rust ────────────────────────────────────────────────────────────────────

export function rustFrameworkName(dir: string): string | null {
  const c = read(dir, "Cargo.toml");
  if (/^\s*axum\s*=/m.test(c)) return "Axum";
  if (/^\s*actix-web\s*=/m.test(c)) return "Actix Web";
  if (/^\s*rocket\s*=/m.test(c)) return "Rocket";
  if (/^\s*poem\s*=/m.test(c)) return "Poem";
  if (/^\s*warp\s*=/m.test(c)) return "Warp";
  return null;
}

export function planRust(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  const port = validPort(site.port) ?? 8080;
  const cargo = read(dir, "Cargo.toml");
  if (/^\[workspace\]/m.test(cargo) && !/^\[package\]/m.test(cargo)) {
    throw new Error("This is a Cargo workspace. Set Root directory to the folder of the program to deploy, or add a Dockerfile.");
  }
  const bin = cargo.match(/\[\[bin\]\][^[]*?name\s*=\s*"([^"]+)"/)?.[1] ?? cargo.match(/\[package\][^[]*?name\s*=\s*"([^"]+)"/)?.[1];
  if (!bin) throw new Error("Cargo.toml has no package name. Set a start command or add a Dockerfile.");
  const lock = read(dir, "Cargo.lock");
  const ssl = /name = "openssl-sys"/.test(lock);
  notes.push(`Rust (stable), cargo build --release, runs ${bin}`);
  const dockerfile = [
    "FROM rust:1-slim-bookworm AS build",
    ...(ssl ? ["RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev && rm -rf /var/lib/apt/lists/*"] : []),
    "WORKDIR /src",
    "COPY . .",
    `RUN ${sh(site.buildCommand || `cargo build --release${lock ? " --locked" : ""} && cp target/release/${shq(bin)} /usr/local/bin/app`)}`,
    "",
    "FROM debian:bookworm-slim",
    `RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates${ssl ? " libssl3" : ""} && rm -rf /var/lib/apt/lists/*`,
    "COPY --from=build /usr/local/bin/app /usr/local/bin/app",
    "USER nobody",
    `ENV PORT=${port} HOST=0.0.0.0 ROCKET_ADDRESS=0.0.0.0 ROCKET_PORT=${port}`,
    `EXPOSE ${port}`,
    site.startCommand ? `CMD ${sh(site.startCommand)}` : 'CMD ["/usr/local/bin/app"]',
    "",
  ].join("\n");
  const fw = rustFrameworkName(dir);
  return { runtime: "rust", port, dockerfilePath: GENERATED_DOCKERFILE, dockerfile, notes, ...(fw ? { framework: fw } : {}) };
}

// ─── Java ────────────────────────────────────────────────────────────────────

export const isJavaProject = (dir: string) => has(dir, "pom.xml") || has(dir, "build.gradle") || has(dir, "build.gradle.kts");

function javaVersion(dir: string): VersionChoice {
  const pom = read(dir, "pom.xml");
  const gradle = read(dir, "build.gradle") + read(dir, "build.gradle.kts");
  const v =
    pom.match(/<java\.version>\s*(\d+)/)?.[1] ??
    pom.match(/<maven\.compiler\.(?:release|target|source)>\s*(?:1\.)?(\d+)/)?.[1] ??
    pom.match(/<release>\s*(\d+)\s*<\/release>/)?.[1] ??
    gradle.match(/JavaLanguageVersion\.of\(\s*(\d+)/)?.[1] ??
    gradle.match(/(?:sourceCompatibility|targetCompatibility)\s*=\s*(?:JavaVersion\.VERSION_(?:1_)?)?['"]?(?:1\.)?(\d+)/)?.[1];
  if (!v) return { version: "21", source: "default" };
  // Eclipse Temurin publishes the LTS releases; a project on a newer non-LTS version builds on the next LTS.
  const n = Number(v);
  const lts = [8, 11, 17, 21, 25].find((x) => x >= n) ?? 25;
  return { version: String(lts), source: lts === n ? (pom ? "pom.xml" : "build.gradle") : `the project asks for Java ${n}` };
}

export function javaFrameworkName(dir: string): string | null {
  const t = read(dir, "pom.xml") + read(dir, "build.gradle") + read(dir, "build.gradle.kts");
  if (/spring-boot|springframework\.boot/.test(t)) return "Spring Boot";
  if (/io\.quarkus/.test(t)) return "Quarkus";
  if (/io\.micronaut/.test(t)) return "Micronaut";
  return null;
}

export function planJava(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  const port = validPort(site.port) ?? 8080;
  const choice = javaVersion(dir);
  const v = choice.version;
  const maven = has(dir, "pom.xml");
  const fw = javaFrameworkName(dir);
  const gradleText = read(dir, "build.gradle") + read(dir, "build.gradle.kts");
  let build: string;
  let image: string;
  if (maven) {
    image = has(dir, "mvnw") ? `eclipse-temurin:${v}-jdk` : `maven:3-eclipse-temurin-${v}`;
    build = `${has(dir, "mvnw") ? "chmod +x mvnw && ./mvnw" : "mvn"} -B -DskipTests package`;
  } else {
    image = has(dir, "gradlew") ? `eclipse-temurin:${v}-jdk` : `gradle:8-jdk${v}`;
    const task = /org\.springframework\.boot/.test(gradleText) ? "bootJar" : "build -x test";
    build = `${has(dir, "gradlew") ? "chmod +x gradlew && ./gradlew" : "gradle"} --no-daemon ${task}`;
  }
  const out = maven ? "target" : "build/libs";
  // Quarkus builds a folder (quarkus-app); everything else one runnable jar.
  const collect =
    `set -e; mkdir -p /out; if [ -f ${out}/quarkus-app/quarkus-run.jar ]; then cp -a ${out}/quarkus-app/. /out/; mv /out/quarkus-run.jar /out/app.jar; exit 0; fi; ` +
    `jar=$(ls ${out}/*.jar 2>/dev/null | grep -v -E '(-plain|-sources|-javadoc|-tests)\\.jar$' | grep -v '/original-' | head -1); ` +
    `if [ -z "$jar" ]; then echo "The build made no runnable .jar in ${out}/"; exit 1; fi; cp "$jar" /out/app.jar`;
  notes.push(`Java ${v} (${choice.source}), ${maven ? "Maven" : "Gradle"}: ${build}`);
  const dockerfile = [
    `FROM ${image} AS build`,
    "WORKDIR /src",
    "COPY . .",
    `RUN ${sh(site.buildCommand || build)}`,
    `RUN ${sh(collect)}`,
    "",
    `FROM eclipse-temurin:${v}-jre`,
    "WORKDIR /app",
    "COPY --from=build /out /app",
    "RUN useradd --create-home --uid 10001 app",
    "USER app",
    `ENV PORT=${port} SERVER_PORT=${port} QUARKUS_HTTP_PORT=${port} QUARKUS_HTTP_HOST=0.0.0.0 MICRONAUT_SERVER_PORT=${port}`,
    // Size the heap from the app's memory limit instead of the whole server's memory.
    "ENV JAVA_TOOL_OPTIONS=-XX:MaxRAMPercentage=75.0",
    `EXPOSE ${port}`,
    site.startCommand ? `CMD ${sh(site.startCommand)}` : 'CMD ["java", "-jar", "/app/app.jar"]',
    "",
  ].join("\n");
  const checks: Finding[] = [{ id: "java-memory", level: "info", title: "Java apps need memory", detail: "Spring Boot usually needs 512 MB to 1 GB. If it runs out, the deploy asks to give it more." }];
  return { runtime: "java", port, dockerfilePath: GENERATED_DOCKERFILE, dockerfile, notes, ...(fw ? { framework: fw } : {}), checks, versions: { java: choice } };
}

// ─── .NET ────────────────────────────────────────────────────────────────────

export function dotnetProject(dir: string): string | null {
  const projects = findFiles(dir, (n) => n.endsWith(".csproj") || n.endsWith(".fsproj"), 3).filter((p) => !/(^|\/)(tests?|.*\.Tests?)(\/|$)/i.test(path.dirname(p)) && !/\.Tests?\.[cf]sproj$/i.test(p));
  if (!projects.length) return null;
  const web = projects.find((p) => /Sdk="Microsoft\.NET\.Sdk\.(Web|BlazorWebAssembly|Razor)"/.test(read(dir, p)));
  return web ?? projects[0]!;
}

export function planDotnet(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  const port = validPort(site.port) ?? 8080;
  const proj = dotnetProject(dir);
  if (!proj) throw new Error("No .csproj file found. Set Root directory to the project folder, or add a Dockerfile.");
  const text = read(dir, proj);
  const tfm = text.match(/<TargetFrameworks?>\s*net(\d+)\.0/)?.[1] ?? "8";
  const v = `${tfm}.0`;
  const asm = text.match(/<AssemblyName>\s*([^<]+?)\s*<\/AssemblyName>/)?.[1] ?? path.basename(proj).replace(/\.[cf]sproj$/, "");
  const wasm = /Sdk="Microsoft\.NET\.Sdk\.BlazorWebAssembly"/.test(text);
  notes.push(`.NET ${v}, dotnet publish ${proj}${wasm ? ", Blazor WebAssembly served by nginx" : `, runs ${asm}.dll`}`);
  const publish = `dotnet publish ${shq(proj)} -c Release -o /out /p:UseAppHost=false`;
  const dockerfile = wasm
    ? [
        `FROM mcr.microsoft.com/dotnet/sdk:${v} AS build`,
        "WORKDIR /src",
        "COPY . .",
        `RUN ${sh(site.buildCommand || publish)}`,
        "",
        "FROM nginx:alpine",
        `RUN ${sh(`echo 'server { listen 80; root /usr/share/nginx/html; index index.html; location / { try_files $uri $uri/ /index.html; } }' > /etc/nginx/conf.d/default.conf`)}`,
        "COPY --from=build /out/wwwroot /usr/share/nginx/html",
        "EXPOSE 80",
        "",
      ]
    : [
        `FROM mcr.microsoft.com/dotnet/sdk:${v} AS build`,
        "WORKDIR /src",
        "COPY . .",
        `RUN ${sh(site.buildCommand || publish)}`,
        "",
        `FROM mcr.microsoft.com/dotnet/aspnet:${v}`,
        "WORKDIR /app",
        "COPY --from=build /out .",
        `ENV ASPNETCORE_HTTP_PORTS=${port} ASPNETCORE_FORWARDEDHEADERS_ENABLED=true PORT=${port}`,
        "USER $APP_UID",
        `EXPOSE ${port}`,
        site.startCommand ? `CMD ${sh(site.startCommand)}` : `CMD ${JSON.stringify(["dotnet", `${asm}.dll`])}`,
        "",
      ];
  return {
    runtime: "dotnet",
    port: wasm ? 80 : port,
    dockerfilePath: GENERATED_DOCKERFILE,
    dockerfile: dockerfile.join("\n"),
    notes,
    framework: wasm ? "Blazor WebAssembly" : "ASP.NET Core",
    versions: { dotnet: { version: v, source: path.basename(proj) } },
  };
}

// ─── Ruby ────────────────────────────────────────────────────────────────────

export function rubyFrameworkName(dir: string): string | null {
  const g = read(dir, "Gemfile") + read(dir, "Gemfile.lock");
  if (has(dir, "config", "application.rb") || /^\s*gem\s+["']rails["']/m.test(g) || /^\s{4}rails \(/m.test(g)) return "Ruby on Rails";
  if (/^\s*gem\s+["']sinatra["']/m.test(g)) return "Sinatra";
  if (/^\s*gem\s+["']hanami["']/m.test(g)) return "Hanami";
  if (has(dir, "config.ru")) return "Rack";
  return null;
}

function rubyVersion(dir: string): VersionChoice {
  const file = read(dir, ".ruby-version").trim().replace(/^ruby-/, "");
  const gem = read(dir, "Gemfile").match(/^\s*ruby\s+["'](?:~>\s*)?(\d+\.\d+)/m)?.[1];
  const lock = read(dir, "Gemfile.lock").match(/RUBY VERSION\s+ruby (\d+\.\d+)/)?.[1];
  const v = file.match(/^\d+\.\d+/)?.[0] ?? gem ?? lock;
  if (v) return { version: v, source: file ? ".ruby-version" : gem ? "Gemfile" : "Gemfile.lock" };
  return { version: "3.4", source: "default" };
}

const RAILS_START = `#!/bin/sh
# Written by Deploy King: prepares the database (creates it or runs migrations), then starts the command.
set -e
if [ "\${1:-}" = "dk-rails-web" ]; then
  shift
  if [ "\${MIGRATE_ON_START:-true}" != "false" ]; then
    echo "Running bin/rails db:prepare (set MIGRATE_ON_START=false to turn this off)"
    ./bin/rails db:prepare
  fi
  exec ./bin/rails server -b 0.0.0.0 -p "\${PORT:-3000}"
fi
exec "$@"
`;

export function planRuby(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  const port = validPort(site.port) ?? 3000;
  const choice = rubyVersion(dir);
  const fw = rubyFrameworkName(dir);
  const lockText = read(dir, "Gemfile.lock");
  const rails = fw === "Ruby on Rails";
  const pg = /^\s{4}pg \(/m.test(lockText);
  const mysql = /^\s{4}mysql2 \(/m.test(lockText);
  const pkg = has(dir, "package.json") ? readPackageJson(dir) : null;
  const assetsNode = rails && pkg?.scripts?.build ? nodeVersionChoice(pkg, site.nodeVersion).version : null;
  const pm = assetsNode ? nodeInstall(dir) : null;
  const precompile = rails && (has(dir, "app", "assets") || /propshaft|sprockets|importmap-rails/.test(lockText));
  const suggestions: Suggestion[] = [];
  if (/^\s{4}solid_queue \(/m.test(lockText) && has(dir, "bin", "jobs")) suggestions.push({ kind: "worker", name: "jobs", command: "./bin/jobs", why: "The app uses Solid Queue for background jobs." });
  if (/^\s{4}sidekiq \(/m.test(lockText)) suggestions.push({ kind: "worker", name: "sidekiq", command: "bundle exec sidekiq", why: "The app uses Sidekiq for background jobs." });

  let start = site.startCommand || procfileWeb(dir);
  if (!start && !rails) {
    if (!has(dir, "config.ru")) throw new Error("Could not work out how to start this Ruby app: there is no config.ru. Set a start command.");
    start = `bundle exec rackup --host 0.0.0.0 --port $PORT`;
  }
  notes.push(`Ruby ${choice.version} (${choice.source})${fw ? `, ${fw}` : ""}, bundle install${precompile ? ", assets:precompile" : ""}, start: ${start ?? "bin/rails db:prepare, then bin/rails server"}`);
  const runtimeLibs = ["curl", "libjemalloc2", "libvips", "sqlite3", "libyaml-0-2", ...(pg ? ["libpq5"] : []), ...(mysql ? ["default-mysql-client"] : [])];
  const buildLibs = ["build-essential", "git", "pkg-config", "libyaml-dev", ...(pg ? ["libpq-dev"] : []), ...(mysql ? ["default-libmysqlclient-dev"] : [])];
  const appDir = rails ? "/rails" : "/app";
  const dockerfile = [
    `FROM ruby:${choice.version}-slim AS base`,
    `WORKDIR ${appDir}`,
    `RUN apt-get update && apt-get install -y --no-install-recommends ${runtimeLibs.join(" ")} && rm -rf /var/lib/apt/lists/*`,
    `ENV RAILS_ENV=production RACK_ENV=production BUNDLE_DEPLOYMENT=1 BUNDLE_PATH=/usr/local/bundle BUNDLE_WITHOUT=development:test RAILS_LOG_TO_STDOUT=1 RAILS_SERVE_STATIC_FILES=1`,
    "",
    "FROM base AS build",
    `RUN apt-get update && apt-get install -y --no-install-recommends ${buildLibs.join(" ")} && rm -rf /var/lib/apt/lists/*`,
    ...(assetsNode && pm ? [...nodeIntoStage(assetsNode), ...pm.setup, `COPY ${pm.manifests.join(" ")} ./`, `RUN ${pm.install}`] : []),
    `COPY Gemfile${has(dir, "Gemfile.lock") ? " Gemfile.lock" : ""} ./`,
    ...(has(dir, "Gemfile.lock") ? [] : ["ENV BUNDLE_DEPLOYMENT=0"]),
    "RUN bundle install && rm -rf ~/.bundle/ /usr/local/bundle/ruby/*/cache /usr/local/bundle/ruby/*/bundler/gems/*/.git",
    "COPY . .",
    ...(rails && has(dir, "config", "bootsnap.rb") ? ["RUN bundle exec bootsnap precompile app/ lib/ || true"] : []),
    ...(precompile ? ["RUN SECRET_KEY_BASE_DUMMY=1 ./bin/rails assets:precompile"] : []),
    ...(site.buildCommand ? [`RUN ${sh(site.buildCommand)}`] : []),
    `RUN rm -rf node_modules ${GENERATED_DOCKERFILE}`,
    "",
    "FROM base",
    "COPY --from=build /usr/local/bundle /usr/local/bundle",
    `COPY --from=build ${appDir} ${appDir}`,
    ...(rails
      ? [
          `COPY ${GENERATED_DIR}/start.sh /usr/local/bin/dk-rails-start`,
          `RUN chmod 755 /usr/local/bin/dk-rails-start && rm -rf ${GENERATED_DIR} && useradd --create-home --uid 1000 --shell /bin/bash rails && mkdir -p db log storage tmp && chown -R rails:rails db log storage tmp`,
        ]
      : ["RUN useradd --create-home --uid 1000 app"]),
    `USER ${rails ? "rails" : "app"}`,
    `ENV PORT=${port}`,
    `EXPOSE ${port}`,
    ...(rails && !start ? ['ENTRYPOINT ["dk-rails-start"]', 'CMD ["dk-rails-web"]'] : [`CMD ${sh(start!)}`]),
    "",
  ].join("\n");
  const checks: Finding[] = [];
  if (rails) {
    checks.push({ id: "rails-runtime", level: "ok", title: "Rails runs in production mode", detail: "At each start: bin/rails db:prepare (turn off with MIGRATE_ON_START=false). Logs go to the Logs tab." });
    if (has(dir, "config", "credentials.yml.enc")) checks.push({ id: "rails-master-key", level: "info", title: "Encrypted credentials", detail: "If the app reads Rails credentials, add RAILS_MASTER_KEY (the contents of config/master.key) to its variables." });
  }
  return {
    runtime: "ruby",
    port,
    dockerfilePath: GENERATED_DOCKERFILE,
    dockerfile,
    notes,
    ...(fw ? { framework: fw } : {}),
    ...(rails ? { files: { [`${GENERATED_DIR}/start.sh`]: RAILS_START } } : {}),
    ...(rails
      ? {
          volumes: [{ name: "storage", mountPath: "/rails/storage", why: "Rails' storage/ folder: the SQLite databases and uploaded files" }],
          secrets: [{ key: "SECRET_KEY_BASE", generator: "hex" as const, why: "Rails signs cookies and sessions with it." }],
        }
      : {}),
    ...(checks.length ? { checks } : {}),
    ...(suggestions.length ? { suggestions } : {}),
    versions: { ruby: choice },
  };
}
