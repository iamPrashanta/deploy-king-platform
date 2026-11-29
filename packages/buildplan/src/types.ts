/**
 * Shared types of the build planner and the project check.
 */

/**
 * How an app is built and run. Every value has a planner in createBuildPlan, a label in RUNTIME_LABEL,
 * and (except node-static, which is chosen by the planner itself) an entry in BUILD_TYPES.
 */
export type Runtime =
  | "static"
  | "node"
  | "node-static"
  | "bun"
  | "deno"
  | "python"
  | "php"
  | "ruby"
  | "go"
  | "rust"
  | "java"
  | "dotnet"
  | "docker"
  | "image";

export type CheckLevel = "ok" | "info" | "warn" | "bad";

/** One line of the project check. The planner adds some of its own (versions, volumes, generated secrets). */
export interface Finding {
  id: string;
  level: CheckLevel;
  title: string;
  detail?: string;
}

/** A folder that must survive redeploys. The worker adds it to the app's volumes on the first deploy. */
export interface PlanVolume {
  name: string;
  mountPath: string;
  why: string;
}

/** A secret the app needs that a random value satisfies. The worker makes it once and keeps it as the app's variable. */
export interface PlanSecret {
  key: string;
  generator: "hex" | "laravel";
  why: string;
}

/** Something worth adding to the app after it is live, such as a queue worker. Suggested, never created by itself. */
export type Suggestion =
  | { kind: "worker"; name: string; command: string; why: string }
  | { kind: "job"; name: string; command: string; schedule: string; why: string };

export interface BuildPlan {
  runtime: Runtime;
  /** Port the app listens on inside the container. Traefik routes to this. */
  port: number;
  /** Dockerfile path relative to the build context. */
  dockerfilePath: string;
  /** Generated Dockerfile contents, or null when the repository's own Dockerfile is used. */
  dockerfile: string | null;
  /** Human-readable notes about what was detected, written to the deploy log. */
  notes: string[];
  /** What the project is, when the planner knows (Laravel, Next.js, Django, ...). */
  framework?: string;
  /** Extra files the generated Dockerfile copies, written into the build folder next to it (path → contents). */
  files?: Record<string, string>;
  /** Folders kept across deploys. */
  volumes?: PlanVolume[];
  /** Secrets generated once and kept as the app's variables. */
  secrets?: PlanSecret[];
  /** Variables that get the app's public address (https://name.example.com) when the user has not set them. */
  appUrlVars?: string[];
  /** Variables the image already sets for production. The user may still override them. */
  env?: Record<string, string>;
  /** Findings of the planner itself, shown in the project check. */
  checks?: Finding[];
  /** Workers and scheduled jobs worth adding. */
  suggestions?: Suggestion[];
  /** Variables the app cannot start without, that no example file names (WordPress' database settings). */
  requiredVars?: Array<{ key: string; why: string }>;
  /** Language versions the plan builds with, and why (shown in the check, used by the deploy questions). */
  versions?: Partial<Record<"php" | "node" | "python" | "ruby" | "go" | "java" | "dotnet", VersionChoice>>;
}

export interface VersionChoice {
  version: string;
  /** Where the version came from, in words: "composer.json needs ^8.3", "your choice", "default". */
  source: string;
  /** When the version the user picked does not satisfy the project: the version that would. */
  needed?: string;
  /** The project's own constraint, e.g. "^8.3". */
  constraint?: string;
}

export interface SiteBuildSettings {
  /** auto | a Runtime the user picked in "Build as". */
  type: string;
  buildCommand?: string | null;
  startCommand?: string | null;
  /** PHP version the user picked ("8.3"); "auto", empty or null = work it out from composer.json. */
  phpVersion?: string | null;
  /** Port the app listens on, when the user set one. Overrides the runtime's default. */
  port?: number | null;
  /** Node.js major version to build with, overriding package.json "engines". */
  nodeVersion?: string | null;
}
