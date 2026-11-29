import path from "node:path";
import fs from "fs-extra";
import Docker from "dockerode";

/**
 * An app's volumes as folders. The deploy worker names each volume dbbkp-<first 8 of the app id>-<name>.
 * Their files are read straight from the container engine's data folder:
 *   DK_VOLUME_ROOT, when set, is that folder (each volume at <root>/<volume>/_data, as Docker lays it out);
 *   otherwise the engine is asked where the volume is.
 * Deploy King must run where that folder can be reached (for the compose stack: mount /var/lib/docker/volumes).
 */

const docker = new Docker();

export const engineVolumeName = (siteId: string, volume: string) => `dbbkp-${siteId.slice(0, 8)}-${volume}`;

export class VolumeError extends Error {}

export async function volumeDir(siteId: string, volume: string): Promise<string> {
  const name = engineVolumeName(siteId, volume);
  let dir: string | null = null;
  if (process.env.DK_VOLUME_ROOT) dir = path.join(process.env.DK_VOLUME_ROOT, name, "_data");
  else {
    try {
      const info: any = await docker.getVolume(name).inspect();
      dir = info?.Mountpoint ?? null;
    } catch (e: any) {
      if (e?.statusCode === 404) throw new VolumeError("This volume has not been created yet. It is made on the app's first deploy.");
      throw new VolumeError("The container engine could not be reached, so the volume's folder is unknown.");
    }
  }
  if (!dir || !(await fs.pathExists(dir))) throw new VolumeError("This volume's folder cannot be reached from where Deploy King runs.");
  try {
    await fs.access(dir, fs.constants.R_OK);
  } catch {
    throw new VolumeError("Deploy King may not read this volume's folder.");
  }
  return dir;
}

/** A path inside `root`. Throws for anything that would leave it (../, absolute paths, a sibling like <root>-other). */
export function insideRoot(root: string, rel: string): string {
  const base = path.resolve(root);
  const clean = path.posix.normalize("/" + String(rel ?? "").replace(/\\/g, "/"));
  const full = path.resolve(base, "." + clean);
  if (full !== base && !full.startsWith(base + path.sep)) throw new VolumeError("That path is outside the volume.");
  return full;
}

/**
 * Like insideRoot, and also refuses a path whose real location (after symbolic links) is outside the root.
 * A link that points at something that does not exist is refused too: writing "through" it would create
 * the file wherever the link points.
 */
export async function realInsideRoot(root: string, rel: string): Promise<string> {
  const full = insideRoot(root, rel);
  const base = await fs.realpath(path.resolve(root));
  // The deepest part of the path that exists decides. lstat, not stat: a dangling link "exists" here.
  let probe = full;
  while (!(await fs.lstat(probe).catch(() => null))) {
    const up = path.dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  const real = await fs.realpath(probe).catch(() => null);
  if (!real || (real !== base && !real.startsWith(base + path.sep))) throw new VolumeError("That path leads outside the volume.");
  return full;
}

/**
 * Writes a file without following a symbolic link in its last part (O_NOFOLLOW), so a link planted
 * between the check and the write cannot send the bytes somewhere else. Use after realInsideRoot.
 */
export async function writeFileNoFollow(file: string, content: string | Buffer): Promise<void> {
  const c = fs.constants;
  const fd = await fs.open(file, c.O_WRONLY | c.O_CREAT | c.O_TRUNC | ((c as any).O_NOFOLLOW ?? 0), 0o644);
  try {
    await fs.writeFile(fd, content);
  } finally {
    await fs.close(fd);
  }
}

/** Reads a regular file without following a symbolic link in its last part. Throws for anything that is not a plain file. */
export async function readFileNoFollow(file: string, maxBytes: number): Promise<Buffer> {
  const c = fs.constants;
  const fd = await fs.open(file, c.O_RDONLY | ((c as any).O_NOFOLLOW ?? 0));
  try {
    const st = await fs.fstat(fd);
    if (!st.isFile()) throw new VolumeError("That is not a file.");
    if (st.size > maxBytes) throw new VolumeError("That file is too large to open here.");
    return await fs.readFile(fd);
  } finally {
    await fs.close(fd);
  }
}

/** Total bytes under a folder (files only; links are not followed). */
export async function folderBytes(dir: string, limit = 200_000): Promise<{ bytes: number; files: number; partial: boolean }> {
  let bytes = 0, files = 0, seen = 0;
  const walk = async (d: string): Promise<boolean> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const e of entries) {
      if (++seen > limit) return false;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!(await walk(p))) return false;
      } else if (e.isFile()) {
        files++;
        bytes += (await fs.lstat(p).catch(() => ({ size: 0 }))).size;
      }
    }
    return true;
  };
  const complete = await walk(dir);
  return { bytes, files, partial: !complete };
}

/**
 * Removes every symbolic link under `root` whose target is outside `root` (or does not exist), and returns
 * their paths relative to `root`. A cloned repository or an unpacked upload is a stranger's files: a link
 * such as `package.json -> /proc/self/environ` would otherwise make the project check, the build planner
 * or the Files page read the platform's own secrets. Links that stay inside the folder are kept.
 */
export async function dropEscapingLinks(root: string, opts: { maxEntries?: number } = {}): Promise<string[]> {
  const base = await fs.realpath(path.resolve(root));
  const max = opts.maxEntries ?? 500_000;
  const removed: string[] = [];
  let seen = 0;
  const walk = async (dir: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (++seen > max) throw new VolumeError(`There are more than ${max} files and folders here.`);
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        const real = await fs.realpath(p).catch(() => null);
        if (!real || (real !== base && !real.startsWith(base + path.sep))) {
          await fs.remove(p);
          removed.push(path.relative(base, p).split(path.sep).join("/"));
        }
      } else if (e.isDirectory() && e.name !== ".git") {
        await walk(p);
      }
    }
  };
  await walk(base);
  return removed;
}
