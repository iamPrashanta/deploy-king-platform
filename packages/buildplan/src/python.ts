import { pickVersion } from "./constraint";
import type { BuildPlan, Finding, SiteBuildSettings, VersionChoice } from "./types";
import { GENERATED_DIR, GENERATED_DOCKERFILE, findFiles, has, procfileWeb, read, sh, validPort } from "./util";

/** Python versions to build with, the preferred first (wide wheel support), then newer, then older. */
const PY_PREFERRED = ["3.12", "3.13", "3.11", "3.14"];
const PY_OLD = ["3.10", "3.9"];

export function pythonText(dir: string) {
  return (read(dir, "requirements.txt") + "\n" + read(dir, "pyproject.toml") + "\n" + read(dir, "Pipfile") + "\n" + read(dir, "setup.py")).toLowerCase();
}

/** Does a Python dependency list name this package (as a whole word, before a version or extra)? */
const dep = (text: string, name: string) => new RegExp(`(^|[\\s"',\\[])${name.replace(/[-_.]/g, "[-_.]")}(\\s*[\\[<>=!~;,"'\\]]|\\s*$)`, "m").test(text);

export function pythonFrameworkName(dir: string): string | null {
  const t = pythonText(dir);
  if (has(dir, "manage.py") || dep(t, "django")) return "Django";
  if (dep(t, "fastapi")) return "FastAPI";
  if (dep(t, "flask")) return "Flask";
  if (dep(t, "streamlit")) return "Streamlit";
  if (dep(t, "gradio")) return "Gradio";
  if (dep(t, "starlette")) return "Starlette";
  if (dep(t, "sanic")) return "Sanic";
  if (dep(t, "aiohttp")) return "aiohttp";
  return null;
}

export const isPythonProject = (dir: string) => has(dir, "requirements.txt") || has(dir, "pyproject.toml") || has(dir, "Pipfile") || has(dir, "setup.py");

export function pythonVersionChoice(dir: string): VersionChoice {
  const file = read(dir, ".python-version").trim().split(/\s+/)[0];
  if (file && /^3\.\d+/.test(file)) {
    const v = file.match(/^3\.\d+/)![0];
    return { version: v, source: ".python-version" };
  }
  const rt = read(dir, "runtime.txt").match(/python-(3\.\d+)/)?.[1];
  if (rt) return { version: rt, source: "runtime.txt" };
  const req = read(dir, "pyproject.toml").match(/requires-python\s*=\s*["']([^"']+)["']/)?.[1] ?? read(dir, "pyproject.toml").match(/^\s*python\s*=\s*["']([^"']+)["']/m)?.[1];
  if (req) {
    const v = pickVersion([req.replace(/\^/g, "^")], PY_PREFERRED, PY_OLD);
    if (v) return { version: v, source: `pyproject.toml asks for ${req}`, constraint: req };
  }
  const pip = read(dir, "Pipfile").match(/python_version\s*=\s*["'](3\.\d+)/)?.[1];
  if (pip) return { version: pip, source: "Pipfile" };
  return { version: "3.12", source: "default" };
}

/** `module:variable` of the object a WSGI/ASGI server runs, found by reading the usual files. */
function findAppObject(dir: string, ctor: RegExp): { target: string; appDir: string | null } | null {
  const files = ["main.py", "app.py", "server.py", "api.py", "wsgi.py", "asgi.py", "application.py", "app/main.py", "app/__init__.py", "app/app.py", "src/main.py", "src/app.py", "src/app/main.py", "api/main.py", "api/index.py"];
  for (const f of files) {
    const text = read(dir, f, 256 * 1024);
    if (!text) continue;
    const v = text.match(new RegExp(`^(\\w+)\\s*(?::\\s*\\w+\\s*)?=\\s*${ctor.source}`, "m"))?.[1];
    const factory = !v && /^def create_app\(/m.test(text) ? "create_app()" : null;
    if (!v && !factory) continue;
    let mod = f.replace(/\.py$/, "").replace(/\/__init__$/, "");
    let appDir: string | null = null;
    if (mod.startsWith("src/")) {
      appDir = "src";
      mod = mod.slice(4);
    }
    return { target: `${mod.replace(/\//g, ".")}:${v ?? factory}`, appDir };
  }
  return null;
}

interface PyInstall {
  steps: string[];
  /** Installs one more package into the same environment. */
  add: (pkg: string) => string;
  label: string;
  venv: boolean;
}

function pythonInstall(dir: string): PyInstall {
  const pip = { add: (p: string) => `pip install ${p}`, venv: false };
  if (has(dir, "uv.lock")) {
    return {
      label: "uv sync",
      venv: true,
      steps: ["RUN pip install uv", "ENV UV_PROJECT_ENVIRONMENT=/app/.venv VIRTUAL_ENV=/app/.venv PATH=/app/.venv/bin:$PATH UV_COMPILE_BYTECODE=1", "COPY . .", "RUN uv sync --frozen --no-dev"],
      add: (p) => `uv pip install ${p}`,
    };
  }
  if (has(dir, "poetry.lock")) {
    return {
      ...pip,
      label: "poetry install",
      steps: ["RUN pip install poetry && poetry config virtualenvs.create false", "COPY pyproject.toml poetry.lock ./", "RUN poetry install --only main --no-root --no-interaction", "COPY . ."],
    };
  }
  if (has(dir, "Pipfile")) {
    const lock = has(dir, "Pipfile.lock");
    return { ...pip, label: "pipenv install", steps: ["RUN pip install pipenv", `COPY Pipfile${lock ? " Pipfile.lock" : ""} ./`, `RUN pipenv install --system${lock ? " --deploy" : ""}`, "COPY . ."] };
  }
  if (has(dir, "requirements.txt")) {
    return { ...pip, label: "pip install -r requirements.txt", steps: ["COPY requirements.txt ./", "RUN pip install -r requirements.txt", "COPY . ."] };
  }
  if (has(dir, "pyproject.toml") && /^\[project\]/m.test(read(dir, "pyproject.toml"))) {
    // Only the dependencies: an app is often not an installable package.
    return { ...pip, label: "the dependencies in pyproject.toml", steps: ["RUN pip install uv", "COPY pyproject.toml ./", "RUN uv pip install --system -r pyproject.toml", "COPY . ."] };
  }
  return { ...pip, label: "pip install .", steps: ["COPY . .", "RUN pip install ."] };
}

export function planPython(dir: string, site: SiteBuildSettings, notes: string[]): BuildPlan {
  const port = validPort(site.port) ?? 8000;
  const t = pythonText(dir);
  const framework = pythonFrameworkName(dir);
  const install = pythonInstall(dir);
  const choice = pythonVersionChoice(dir);
  const checks: Finding[] = [];
  const extra: string[] = [];
  const ensure = (pkg: string, mod: string) => extra.push(`RUN ${sh(`python -c "import ${mod}" 2>/dev/null || ${install.add(pkg)}`)}`);
  let start = site.startCommand || procfileWeb(dir);
  // Runs before the server in the web container only: workers start with their own command.
  let migrate: string | null = null;

  if (!start) {
    if (framework === "Django" && has(dir, "manage.py")) {
      const wsgi = findFiles(dir, (n) => n === "wsgi.py", 2).find((p) => p.split("/").length === 2 && has(dir, p.split("/")[0]!, "settings.py")) ?? findFiles(dir, (n) => n === "wsgi.py", 2)[0];
      if (!wsgi) throw new Error("This Django project has no wsgi.py next to its settings. Set a start command.");
      ensure("gunicorn", "gunicorn");
      start = `gunicorn ${wsgi.replace(/\.py$/, "").replace(/\//g, ".")} --bind 0.0.0.0:$PORT --workers 2 --access-logfile -`;
      extra.push(`RUN ${sh("python manage.py collectstatic --noinput >/dev/null 2>&1 || echo 'collectstatic skipped (STATIC_ROOT is not set or settings need variables)'")}`);
      migrate = 'if [ "${MIGRATE_ON_START:-true}" != "false" ]; then echo "Running python manage.py migrate (set MIGRATE_ON_START=false to turn this off)"; python manage.py migrate --noinput; fi';
      checks.push({ id: "django-migrate", level: "ok", title: "Migrations run at each start", detail: "python manage.py migrate runs before the server starts. Turn it off with MIGRATE_ON_START=false." });
      checks.push({ id: "django-hosts", level: "info", title: "Allow the app's address in ALLOWED_HOSTS", detail: "With DEBUG off, Django answers only the host names in ALLOWED_HOSTS. Add the app's domain there (many projects read it from a variable)." });
      if (!dep(t, "whitenoise")) checks.push({ id: "django-static", level: "info", title: "Static files need WhiteNoise", detail: "With DEBUG off, Django does not serve CSS and JavaScript itself. Add whitenoise to serve them from the app." });
    } else if (framework === "FastAPI" || framework === "Starlette") {
      const found = findAppObject(dir, framework === "FastAPI" ? /FastAPI\(/ : /Starlette\(/);
      if (!found) throw new Error(`Could not find the ${framework} app object (app = ${framework}()) in main.py, app.py or app/main.py. Set a start command.`);
      ensure("uvicorn", "uvicorn");
      start = `uvicorn ${found.target} --host 0.0.0.0 --port $PORT --proxy-headers --forwarded-allow-ips='*'${found.appDir ? ` --app-dir ${found.appDir}` : ""}`;
    } else if (framework === "Flask") {
      const found = findAppObject(dir, /Flask\(/);
      if (!found) throw new Error("Could not find the Flask app object (app = Flask(__name__)) in app.py, main.py or app/__init__.py. Set a start command.");
      ensure("gunicorn", "gunicorn");
      start = `gunicorn --bind 0.0.0.0:$PORT --workers 2 --access-logfile -${found.appDir ? ` --chdir ${found.appDir}` : ""} '${found.target}'`;
    } else if (framework === "Streamlit") {
      const f = ["streamlit_app.py", "app.py", "main.py", "Home.py"].find((x) => has(dir, x));
      if (f) start = `streamlit run ${f} --server.port $PORT --server.address 0.0.0.0 --server.headless true`;
    } else if (framework === "Gradio") {
      const f = ["app.py", "main.py"].find((x) => has(dir, x));
      if (f) start = `GRADIO_SERVER_NAME=0.0.0.0 GRADIO_SERVER_PORT=$PORT python ${f}`;
    }
    if (!start && dep(t, "gunicorn")) {
      const found = findAppObject(dir, /\w+\(/);
      if (found) start = `gunicorn --bind 0.0.0.0:$PORT ${found.target}`;
    }
    if (!start) {
      const f = ["main.py", "app.py", "server.py", "run.py"].find((x) => has(dir, x));
      if (!f) throw new Error("Could not work out how to start this Python app. Add a Procfile with a web: line, or set a start command.");
      start = `python ${f}`;
    }
  }

  notes.push(`Python ${choice.version} (${choice.source}), install: ${install.label}, start: ${start}`);
  const dockerfile = [
    `FROM python:${choice.version}-slim`,
    "ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1",
    "WORKDIR /app",
    ...install.steps,
    ...extra,
    ...(site.buildCommand ? [`RUN ${sh(site.buildCommand)}`] : []),
    `RUN rm -rf ${GENERATED_DIR} ${GENERATED_DOCKERFILE} && useradd --create-home --uid 10001 app && mkdir -p /data && chown -R app:app /app /data`,
    "USER app",
    `ENV PORT=${port}`,
    `EXPOSE ${port}`,
    `CMD ${sh(migrate ? `${migrate}; exec ${start}` : start)}`,
    "",
  ].join("\n");

  return {
    runtime: "python",
    port,
    dockerfilePath: GENERATED_DOCKERFILE,
    dockerfile,
    notes,
    ...(framework ? { framework } : {}),
    ...(framework === "Django" ? { secrets: [{ key: "SECRET_KEY", generator: "hex" as const, why: "Django signs sessions with it, if the settings read it from SECRET_KEY." }] } : {}),
    ...(checks.length ? { checks } : {}),
    versions: { python: choice },
  };
}
