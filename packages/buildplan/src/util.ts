import fs from "fs";
import path from "path";
import type { Runtime } from "./types";

export const GENERATED_DOCKERFILE = ".dbbkp.Dockerfile";
/** Folder for the extra files of a generated build (start scripts, server config). Removed after the build. */
export const GENERATED_DIR = ".dbbkp";

export const has = (dir: string, ...parts: string[]) => fs.existsSync(path.join(dir, ...parts));

export const read = (dir: string, file: string, max = 512 * 1024) => {
  try {
    const p = path.join(dir, file);
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > max) return "";
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
};

export const readJson = (dir: string, file: string): any => {
  try {
    return JSON.parse(read(dir, file) || "null");
  } catch {
    return null;
  }
};

/** Names in a folder (files and folders), [] when it cannot be read. */
export const list = (dir: string, sub = ""): fs.Dirent[] => {
  try {
    return fs.readdirSync(path.join(dir, sub), { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Files matching `test` up to `depth` folders down, skipping dependency and build folders. Paths are relative. */
export function findFiles(dir: string, test: (name: string) => boolean, depth = 2): string[] {
  const out: string[] = [];
  const skip = new Set(["node_modules", "vendor", ".git", "bin", "obj", "target", "dist", "build", ".venv", "venv"]);
  const walk = (rel: string, d: number) => {
    for (const e of list(dir, rel)) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isFile() && test(e.name)) out.push(p);
      else if (e.isDirectory() && d > 0 && !skip.has(e.name) && !e.name.startsWith(".")) walk(p, d - 1);
    }
  };
  walk("", depth);
  return out.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

/** JSON-array ("exec") form so arbitrary user commands cannot break Dockerfile syntax. */
export const sh = (cmd: string) => JSON.stringify(["sh", "-c", cmd]);

/** `web:` entry of a Procfile, if the repository has one. */
export function procfileWeb(dir: string): string | null {
  const match = read(dir, "Procfile").match(/^web:\s*(.+)$/m);
  return match?.[1] ? match[1].trim() : null;
}

export const validPort = (p: number | null | undefined) => (p && Number.isInteger(p) && p > 0 && p < 65536 ? p : null);

/** A shell word, quoted only when it has to be. For values the planner itself puts into commands. */
export const shq = (s: string) => (/^[A-Za-z0-9_./:@%+=-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

export const RUNTIME_LABEL: Record<Runtime | (string & {}), string> = {
  static: "Static site (nginx)",
  node: "Node.js",
  "node-static": "Static build (nginx)",
  bun: "Bun",
  deno: "Deno",
  python: "Python",
  php: "PHP (Apache)",
  ruby: "Ruby",
  go: "Go",
  rust: "Rust",
  java: "Java",
  dotnet: ".NET",
  docker: "Your Dockerfile",
  image: "Docker image",
};
