/**
 * One-click templates. An app template is a public Docker image with the port it serves on, the folders
 * that must survive redeploys, and the variables it needs. A framework template (category "Starters")
 * deploys the framework's public starter repository through the normal Git flow: the project check and
 * the build planner do the rest, exactly as for the user's own repository.
 *
 * Every image, port and data folder below was checked against the image's own documentation (Nov 2026).
 */
/** How a person shops for an app: what it is for, not how it is built. */
export const CATEGORIES = ["Starters", "CMS and blogs", "Productivity", "Developer tools", "Automation", "Monitoring", "Media", "AI", "Analytics", "Basics"] as const;

export type TemplateVar = {
  key: string;
  value?: string;
  label?: string;
  secret?: "hex";
  /** Put before a generated secret, e.g. "admin:" for user:password values. */
  secretPrefix?: string;
  appUrl?: boolean;
  /** The app's host name without https:// (for settings such as ALLOWED_HOSTS). */
  appHost?: boolean;
  /** A value built around the app's address: "{url}" is replaced by it (GitLab's settings line). */
  format?: string;
  /** Also give the variable to the build (framework templates only). */
  buildTime?: boolean;
  required?: boolean;
};
export type Template = {
  id: string;
  name: string;
  /** Shelves of the Templates page, in the order they are shown (CATEGORIES). */
  category: (typeof CATEGORIES)[number];
  description: string;
  /** Image apps: the image to run. */
  image?: string;
  /** Framework starters: the public repository to deploy (Root directory for repositories with several starters). */
  repo?: { url: string; branch: string; rootDirectory?: string; buildAs?: string };
  /**
   * A PostgreSQL database made for the app through the Databases path (database.create), so it shows on the
   * Databases page like any other. `env` says which app variable gets which part of the connection.
   * `showOnce`: the app's web installer asks for these values, so the panel shows them once after the deploy.
   */
  database?: { env: Record<string, "host" | "hostport" | "port" | "name" | "user" | "password" | "url">; showOnce?: boolean };
  /** What the app needs that Deploy King cannot make for it, in one sentence (shown before deploying). */
  needs?: string;
  /** What to do once it is live, in one or two sentences. */
  afterDeploy?: string;
  /** Process limit when the default (256) is too small. */
  pidsLimit?: number;
  /** Port the app serves on. For a repository, only when the check could not find it by itself. */
  port?: number;
  color: string;
  volumes: { name: string; mountPath: string }[];
  env: TemplateVar[];
  docs: string;
  /** Memory limit in MB when the default (512 MB) is too small. */
  memoryMb?: number;
  /** Extra variables used only when the server has no HTTPS (DBBKP_TLS=false). */
  noTlsEnv?: TemplateVar[];
};

export const TEMPLATES: Template[] = [
  // ─── Frameworks: official (or hosting providers' maintained) starter repositories ───
  {
    id: "laravel", name: "Laravel", category: "Starters", color: "#f9322c",
    description: "The official Laravel starter (13.x). PHP 8.3, Vite assets, SQLite kept on a volume, APP_KEY made for you.",
    repo: { url: "https://github.com/laravel/laravel", branch: "13.x" }, volumes: [], env: [], docs: "https://laravel.com/docs",
  },
  {
    id: "nextjs", name: "Next.js", category: "Starters", color: "#111111",
    description: "A minimal Next.js app (Render's hello-world example). Built once, then served by next start.",
    repo: { url: "https://github.com/render-examples/nextjs-hello-world", branch: "main" }, volumes: [], env: [], docs: "https://nextjs.org/docs",
  },
  {
    id: "astro", name: "Astro", category: "Starters", color: "#bc52ee",
    description: "The finished blog from Astro's official tutorial. Built to static files and served by nginx.",
    repo: { url: "https://github.com/withastro/blog-tutorial-demo", branch: "complete" }, volumes: [], env: [], docs: "https://docs.astro.build",
  },
  {
    id: "nuxt", name: "Nuxt", category: "Starters", color: "#00dc82",
    description: "The official Nuxt starter (v4), run as a Node.js server.",
    repo: { url: "https://github.com/nuxt/starter", branch: "v4" }, volumes: [], env: [], docs: "https://nuxt.com/docs",
  },
  {
    id: "sveltekit", name: "SvelteKit", category: "Starters", color: "#ff3e00",
    description: "A SvelteKit app with the Node.js adapter (Render's example).",
    repo: { url: "https://github.com/render-examples/sveltekit", branch: "main" }, volumes: [], env: [], docs: "https://svelte.dev/docs/kit",
  },
  {
    id: "react-router", name: "React Router", category: "Starters", color: "#f44250",
    description: "The official React Router framework template (the successor of Remix), built with its own Dockerfile.",
    repo: { url: "https://github.com/remix-run/react-router-templates", branch: "main", rootDirectory: "default" }, port: 3000, volumes: [], env: [], docs: "https://reactrouter.com",
  },
  {
    id: "express", name: "Express", category: "Starters", color: "#353535",
    description: "A small Express server (Render's hello-world example).",
    repo: { url: "https://github.com/render-examples/express-hello-world", branch: "main" }, volumes: [], env: [], docs: "https://expressjs.com",
  },
  {
    id: "nestjs", name: "NestJS", category: "Starters", color: "#e0234e",
    description: "The official NestJS TypeScript starter.",
    repo: { url: "https://github.com/nestjs/typescript-starter", branch: "master" }, volumes: [], env: [], docs: "https://docs.nestjs.com",
  },
  {
    id: "django", name: "Django", category: "Starters", color: "#0c4b33",
    description: "A Django app with WhiteNoise and gunicorn (Render's example), on SQLite kept on a volume.",
    repo: { url: "https://github.com/render-examples/django", branch: "main" },
    volumes: [{ name: "data", mountPath: "/data" }],
    env: [
      { key: "SECRET_KEY", secret: "hex", label: "Django signs sessions with it" },
      { key: "DATABASE_URL", value: "sqlite:////data/db.sqlite3", label: "SQLite on the app's volume" },
      { key: "RENDER", value: "true", buildTime: true, label: "This starter turns debug mode off when RENDER is set" },
      { key: "RENDER_EXTERNAL_HOSTNAME", appHost: true, label: "This starter allows this host name" },
    ],
    docs: "https://docs.djangoproject.com",
  },
  {
    id: "fastapi", name: "FastAPI", category: "Starters", color: "#009688",
    description: "A FastAPI app served by uvicorn (Render's example).",
    repo: { url: "https://github.com/render-examples/fastapi", branch: "main" }, volumes: [], env: [], docs: "https://fastapi.tiangolo.com",
  },
  {
    id: "flask", name: "Flask", category: "Starters", color: "#3b8ea5",
    description: "Hello world in Flask, served by gunicorn (Render's example).",
    repo: { url: "https://github.com/render-examples/flask-hello-world", branch: "main" }, volumes: [], env: [], docs: "https://flask.palletsprojects.com",
  },
  {
    id: "symfony", name: "Symfony", category: "Starters", color: "#000000",
    description: "The official Symfony demo blog, on PHP with SQLite.",
    repo: { url: "https://github.com/symfony/demo", branch: "main" }, volumes: [], env: [], docs: "https://symfony.com/doc",
  },
  {
    id: "spring-boot", name: "Spring Boot", category: "Starters", color: "#6db33f",
    description: "The official Spring Boot guide app (Java 17, Maven).", memoryMb: 1024,
    repo: { url: "https://github.com/spring-guides/gs-spring-boot", branch: "main", rootDirectory: "complete" }, volumes: [], env: [], docs: "https://spring.io/guides/gs/spring-boot",
  },

  // ─── Apps ──────────────────────────────────────────────────────────────────
  // ─── CMS and blogs ─────────────────────────────────────────────────────────
  {
    id: "wordpress", name: "WordPress", category: "CMS and blogs", color: "#21759b",
    description: "The most used website and blog software, from the official image.",
    image: "wordpress:latest", port: 80,
    volumes: [{ name: "html", mountPath: "/var/www/html" }],
    env: [
      { key: "WORDPRESS_DB_HOST", required: true, label: "Your MySQL server, e.g. mysql.example.com:3306" },
      { key: "WORDPRESS_DB_USER", required: true, label: "Database user" },
      { key: "WORDPRESS_DB_PASSWORD", required: true, label: "Database password" },
      { key: "WORDPRESS_DB_NAME", value: "wordpress", label: "The database must already exist" },
    ],
    needs: "WordPress needs a MySQL server. Deploy King cannot make MySQL databases yet, so enter one you already have.",
    docs: "https://hub.docker.com/_/wordpress",
  },
  {
    id: "wordpress-multisite", name: "WordPress Multisite", category: "CMS and blogs", color: "#1e5a7a",
    description: "One WordPress that runs a network of sites, from the official image.",
    image: "wordpress:latest", port: 80,
    volumes: [{ name: "html", mountPath: "/var/www/html" }],
    env: [
      { key: "WORDPRESS_DB_HOST", required: true, label: "Your MySQL server, e.g. mysql.example.com:3306" },
      { key: "WORDPRESS_DB_USER", required: true, label: "Database user" },
      { key: "WORDPRESS_DB_PASSWORD", required: true, label: "Database password" },
      { key: "WORDPRESS_DB_NAME", value: "wordpress", label: "The database must already exist" },
      { key: "WORDPRESS_CONFIG_EXTRA", value: "define('WP_ALLOW_MULTISITE', true);", label: "Turns on the Network Setup screen" },
    ],
    needs: "WordPress needs a MySQL server. Deploy King cannot make MySQL databases yet, so enter one you already have.",
    afterDeploy: "Finish the install, then open Tools, Network Setup. Sub-directories (example.com/site2) work with this one address. Sub-domains (site2.example.com) need a wildcard domain that points at this server.",
    docs: "https://developer.wordpress.org/advanced-administration/multisite/create-network/",
  },
  {
    id: "ghost", name: "Ghost", category: "CMS and blogs", color: "#15171a",
    description: "Publishing platform for blogs and newsletters, from the official image.",
    image: "ghost:latest", port: 2368,
    volumes: [{ name: "content", mountPath: "/var/lib/ghost/content" }],
    env: [
      { key: "url", appUrl: true, label: "The blog's address" },
      { key: "database__client", value: "mysql" },
      { key: "database__connection__host", required: true, label: "Your MySQL 8 server" },
      { key: "database__connection__user", required: true, label: "Database user" },
      { key: "database__connection__password", required: true, label: "Database password" },
      { key: "database__connection__database", value: "ghost" },
    ],
    needs: "Ghost needs a MySQL 8 server in production. Deploy King cannot make MySQL databases yet, so enter one you already have.",
    docs: "https://hub.docker.com/_/ghost",
  },
  {
    id: "joomla", name: "Joomla", category: "CMS and blogs", color: "#5091cd",
    description: "Content management system for websites and portals, on PostgreSQL made for it.",
    image: "joomla:latest", port: 80,
    volumes: [{ name: "html", mountPath: "/var/www/html" }],
    env: [{ key: "JOOMLA_DB_TYPE", value: "pgsql" }],
    database: { env: { JOOMLA_DB_HOST: "hostport", JOOMLA_DB_USER: "user", JOOMLA_DB_PASSWORD: "password", JOOMLA_DB_NAME: "name" }, showOnce: true },
    afterDeploy: "Open the app and follow the installer. Choose PostgreSQL and enter the database details shown after the deploy.",
    docs: "https://hub.docker.com/_/joomla",
  },
  {
    id: "drupal", name: "Drupal", category: "CMS and blogs", color: "#0678be",
    description: "Content management system for larger websites. Uses SQLite, kept on a volume.",
    image: "drupal:latest", port: 80,
    volumes: [
      { name: "sites", mountPath: "/var/www/html/sites" },
      { name: "modules", mountPath: "/var/www/html/modules" },
      { name: "profiles", mountPath: "/var/www/html/profiles" },
      { name: "themes", mountPath: "/var/www/html/themes" },
    ],
    env: [],
    afterDeploy: "Open the app and follow the installer. Choose SQLite as the database: its file stays in the sites volume.",
    docs: "https://hub.docker.com/_/drupal",
  },

  {
    id: "n8n", name: "n8n", category: "Automation", color: "#ea4b71",
    description: "Workflow automation with 400+ integrations and a visual editor.",
    image: "n8nio/n8n:latest", port: 5678, memoryMb: 1536,
    volumes: [{ name: "data", mountPath: "/home/node/.n8n" }],
    env: [
      { key: "N8N_ENCRYPTION_KEY", secret: "hex", label: "Encrypts saved credentials" },
      { key: "WEBHOOK_URL", appUrl: true, label: "Public URL for webhooks" },
      { key: "N8N_PROXY_HOPS", value: "1" },
      { key: "GENERIC_TIMEZONE", value: "UTC" },
    ],
    noTlsEnv: [{ key: "N8N_SECURE_COOKIE", value: "false", label: "Lets n8n sign you in over plain http" }],
    docs: "https://docs.n8n.io",
  },
  {
    id: "uptime-kuma", name: "Uptime Kuma", category: "Monitoring", color: "#5cdd8b",
    description: "Self-hosted uptime monitoring with status pages and alerts.",
    image: "louislam/uptime-kuma:1", port: 3001,
    volumes: [{ name: "data", mountPath: "/app/data" }], env: [], docs: "https://github.com/louislam/uptime-kuma",
  },
  {
    id: "redmine", name: "Redmine", category: "Developer tools", color: "#b32024",
    description: "Project management and issue tracking, on PostgreSQL made for it.",
    image: "redmine:latest", port: 3000,
    volumes: [{ name: "files", mountPath: "/usr/src/redmine/files" }],
    env: [{ key: "SECRET_KEY_BASE", secret: "hex", label: "Signs sessions" }],
    database: { env: { REDMINE_DB_POSTGRES: "host", REDMINE_DB_PORT: "port", REDMINE_DB_USERNAME: "user", REDMINE_DB_PASSWORD: "password", REDMINE_DB_DATABASE: "name" } },
    docs: "https://hub.docker.com/_/redmine",
  },
  {
    id: "gitlab", name: "GitLab CE", category: "Developer tools", color: "#fc6d26",
    description: "Git hosting with CI/CD, issues and a registry. Heavy: needs about 4 GB of memory for itself.",
    image: "gitlab/gitlab-ce:latest", port: 80, memoryMb: 4096, pidsLimit: 4096,
    volumes: [{ name: "config", mountPath: "/etc/gitlab" }, { name: "logs", mountPath: "/var/log/gitlab" }, { name: "data", mountPath: "/var/opt/gitlab" }],
    env: [
      {
        key: "GITLAB_OMNIBUS_CONFIG",
        format: "external_url '{url}'; gitlab_rails['nginx']['listen_port'] = 80; gitlab_rails['nginx']['listen_https'] = false; letsencrypt['enable'] = false",
        label: "Behind Deploy King's proxy, GitLab serves plain HTTP inside",
      },
    ],
    afterDeploy: "The first start takes several minutes. Sign in as root: the first password is in initial_root_password in the config volume (deleted after 24 hours). Git works over HTTPS; SSH on port 22 is not routed.",
    docs: "https://docs.gitlab.com/install/docker/",
  },
  {
    id: "gitea", name: "Gitea", category: "Developer tools", color: "#609926",
    description: "Lightweight Git hosting with issues, pull requests and CI.",
    image: "gitea/gitea:1", port: 3000,
    volumes: [{ name: "data", mountPath: "/data" }],
    env: [{ key: "GITEA__server__ROOT_URL", appUrl: true }], docs: "https://docs.gitea.com",
  },
  {
    id: "vaultwarden", name: "Vaultwarden", category: "Productivity", color: "#175ddc",
    description: "Bitwarden-compatible password manager server.",
    image: "vaultwarden/server:latest", port: 80,
    volumes: [{ name: "data", mountPath: "/data" }],
    env: [{ key: "DOMAIN", appUrl: true }, { key: "SIGNUPS_ALLOWED", value: "true", label: "Set to false after creating your account" }],
    docs: "https://github.com/dani-garcia/vaultwarden/wiki",
  },
  {
    id: "grafana", name: "Grafana", category: "Monitoring", color: "#f46800",
    description: "Dashboards and alerting for metrics, logs and traces.",
    image: "grafana/grafana-oss:latest", port: 3000, memoryMb: 768,
    volumes: [{ name: "data", mountPath: "/var/lib/grafana" }],
    env: [{ key: "GF_SERVER_ROOT_URL", appUrl: true }, { key: "GF_SECURITY_ADMIN_PASSWORD", secret: "hex", label: "Password for the admin user" }],
    docs: "https://grafana.com/docs/grafana/latest/",
  },
  {
    id: "metabase", name: "Metabase", category: "Analytics", color: "#509ee3",
    description: "Ask questions about your data and share dashboards.",
    image: "metabase/metabase:latest", port: 3000, memoryMb: 1536,
    volumes: [{ name: "data", mountPath: "/metabase-data" }],
    env: [{ key: "MB_DB_FILE", value: "/metabase-data/metabase.db" }, { key: "MB_SITE_URL", appUrl: true }],
    docs: "https://www.metabase.com/docs/latest/",
  },
  {
    id: "open-webui", name: "Open WebUI", category: "AI", color: "#4b4b57",
    description: "Chat interface for Ollama and OpenAI-compatible models.",
    image: "ghcr.io/open-webui/open-webui:main", port: 8080, memoryMb: 2048,
    volumes: [{ name: "data", mountPath: "/app/backend/data" }],
    env: [{ key: "WEBUI_SECRET_KEY", secret: "hex" }, { key: "OLLAMA_BASE_URL", label: "e.g. http://ollama:11434 (optional)" }],
    docs: "https://docs.openwebui.com",
  },
  {
    id: "memos", name: "Memos", category: "Productivity", color: "#ffa64d",
    description: "Lightweight note taking with Markdown and tags.",
    image: "neosmemo/memos:stable", port: 5230,
    volumes: [{ name: "data", mountPath: "/var/opt/memos" }], env: [], docs: "https://www.usememos.com/docs",
  },
  {
    id: "excalidraw", name: "Excalidraw", category: "Productivity", color: "#6965db",
    description: "Hand-drawn style whiteboard for sketches and diagrams.",
    image: "excalidraw/excalidraw:latest", port: 80, volumes: [], env: [], docs: "https://github.com/excalidraw/excalidraw",
  },
  {
    id: "adminer", name: "Adminer", category: "Developer tools", color: "#34567c",
    description: "Database manager for MySQL, PostgreSQL, SQLite and more in one page.",
    image: "adminer:latest", port: 8080, volumes: [], env: [], docs: "https://www.adminer.org",
  },
  {
    id: "mailpit", name: "Mailpit", category: "Developer tools", color: "#2d9cdb",
    description: "Email testing: catches outgoing mail and shows it in a web inbox.",
    image: "axllent/mailpit:latest", port: 8025, volumes: [], env: [], docs: "https://mailpit.axllent.org",
  },
  {
    id: "freshrss", name: "FreshRSS", category: "Productivity", color: "#0062be",
    description: "Feed reader for RSS and Atom, with a mobile-friendly web view.",
    image: "freshrss/freshrss:latest", port: 80,
    volumes: [{ name: "data", mountPath: "/var/www/FreshRSS/data" }, { name: "extensions", mountPath: "/var/www/FreshRSS/extensions" }],
    env: [{ key: "TZ", value: "UTC", label: "Time zone" }], docs: "https://freshrss.github.io/FreshRSS/",
  },
  {
    id: "linkding", name: "linkding", category: "Productivity", color: "#5856e0",
    description: "Bookmark manager: save, tag and search links.",
    image: "sissbruecker/linkding:latest", port: 9090,
    volumes: [{ name: "data", mountPath: "/etc/linkding/data" }],
    env: [
      { key: "LD_SUPERUSER_NAME", value: "admin", label: "First user" },
      { key: "LD_SUPERUSER_PASSWORD", secret: "hex", label: "Password of the first user" },
      { key: "LD_CSRF_TRUSTED_ORIGINS", appUrl: true, label: "The app's address, so forms work behind the proxy" },
    ],
    docs: "https://linkding.link",
  },
  {
    id: "actual", name: "Actual Budget", category: "Productivity", color: "#8719e0",
    description: "Personal budgeting app with envelope budgeting and sync.",
    image: "actualbudget/actual-server:latest", port: 5006,
    volumes: [{ name: "data", mountPath: "/data" }], env: [], docs: "https://actualbudget.org/docs",
  },
  {
    id: "gotify", name: "Gotify", category: "Developer tools", color: "#3a87c8",
    description: "Send and receive push notifications through a simple REST API.",
    image: "gotify/server:latest", port: 80,
    volumes: [{ name: "data", mountPath: "/app/data" }],
    env: [{ key: "GOTIFY_DEFAULTUSER_PASS", secret: "hex", label: "Password of the admin user" }], docs: "https://gotify.net/docs",
  },
  {
    id: "mealie", name: "Mealie", category: "Productivity", color: "#e58325",
    description: "Recipe manager and meal planner. Imports recipes from any website.",
    image: "ghcr.io/mealie-recipes/mealie:latest", port: 9000, memoryMb: 1024,
    volumes: [{ name: "data", mountPath: "/app/data" }],
    env: [{ key: "BASE_URL", appUrl: true }, { key: "ALLOW_SIGNUP", value: "false", label: "Set to true to let others sign up" }],
    docs: "https://docs.mealie.io",
  },
  {
    id: "kanboard", name: "Kanboard", category: "Productivity", color: "#d40000",
    description: "Kanban project management that stays small and simple.",
    image: "kanboard/kanboard:latest", port: 80,
    volumes: [{ name: "data", mountPath: "/var/www/app/data" }, { name: "plugins", mountPath: "/var/www/app/plugins" }], env: [],
    docs: "https://docs.kanboard.org",
  },
  {
    id: "searxng", name: "SearXNG", category: "Productivity", color: "#3050ff",
    description: "Private metasearch engine: results from many search engines, no tracking.",
    image: "searxng/searxng:latest", port: 8080,
    volumes: [{ name: "config", mountPath: "/etc/searxng" }, { name: "cache", mountPath: "/var/cache/searxng" }],
    env: [{ key: "SEARXNG_BASE_URL", appUrl: true }], docs: "https://docs.searxng.org",
  },
  {
    id: "audiobookshelf", name: "Audiobookshelf", category: "Media", color: "#30416b",
    description: "Audiobook and podcast server with apps for phones.",
    image: "ghcr.io/advplyr/audiobookshelf:latest", port: 80,
    volumes: [{ name: "config", mountPath: "/config" }, { name: "metadata", mountPath: "/metadata" }, { name: "audiobooks", mountPath: "/audiobooks" }, { name: "podcasts", mountPath: "/podcasts" }],
    env: [{ key: "TZ", value: "UTC", label: "Time zone" }], docs: "https://www.audiobookshelf.org/docs",
  },
  {
    id: "navidrome", name: "Navidrome", category: "Media", color: "#0084ff",
    description: "Music server and streamer. Upload music to the music volume.",
    image: "navidrome/navidrome:latest", port: 4533,
    volumes: [{ name: "data", mountPath: "/data" }, { name: "music", mountPath: "/music" }],
    env: [{ key: "ND_LOGLEVEL", value: "info" }], docs: "https://www.navidrome.org/docs",
  },
  {
    id: "trilium", name: "Trilium Notes", category: "Productivity", color: "#4a6fa5",
    description: "Hierarchical note taking for building a personal knowledge base.",
    image: "triliumnext/trilium:stable", port: 8080,
    volumes: [{ name: "data", mountPath: "/home/node/trilium-data" }], env: [], docs: "https://docs.triliumnotes.org",
  },
  {
    id: "privatebin", name: "PrivateBin", category: "Developer tools", color: "#4a5568",
    description: "Pastebin where the server never sees the text: it is encrypted in the browser.",
    image: "privatebin/nginx-fpm-alpine:latest", port: 8080,
    volumes: [{ name: "data", mountPath: "/srv/data" }], env: [], docs: "https://github.com/PrivateBin/docker-nginx-fpm-alpine",
  },
  {
    id: "stirling-pdf", name: "Stirling PDF", category: "Productivity", color: "#c62828",
    description: "PDF tools in the browser: merge, split, convert, compress, sign. Nothing is stored.",
    image: "stirlingtools/stirling-pdf:latest", port: 8080, memoryMb: 1536, volumes: [], env: [], docs: "https://docs.stirlingpdf.com",
  },
  {
    id: "it-tools", name: "IT-Tools", category: "Developer tools", color: "#18a058",
    description: "Handy tools for developers: converters, generators, formatters. Runs in the browser.",
    image: "corentinth/it-tools:latest", port: 80, volumes: [], env: [], docs: "https://github.com/CorentinTh/it-tools",
  },
  {
    id: "silverbullet", name: "SilverBullet", category: "Productivity", color: "#2a2a2a",
    description: "Markdown notes in the browser, kept as plain files.",
    image: "ghcr.io/silverbulletmd/silverbullet:latest", port: 3000,
    volumes: [{ name: "space", mountPath: "/space" }],
    env: [{ key: "SB_USER", secret: "hex", secretPrefix: "admin:", label: "Sign-in as user:password" }], docs: "https://silverbullet.md",
  },
  {
    id: "nginx", name: "Nginx hello", category: "Basics", color: "#009639",
    description: "The nginx welcome page. A quick way to test domains and HTTPS.",
    image: "nginx:alpine", port: 80, volumes: [], env: [], docs: "https://hub.docker.com/_/nginx",
  },
  {
    id: "whoami", name: "whoami", category: "Basics", color: "#24a1c1",
    description: "Echoes the request headers back. Handy for debugging the proxy.",
    image: "traefik/whoami:latest", port: 80, volumes: [], env: [], docs: "https://github.com/traefik/whoami",
  },
];
