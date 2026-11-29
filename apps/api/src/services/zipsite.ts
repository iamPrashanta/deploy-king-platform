import path from "path";
import fs from "fs-extra";
import AdmZip from "adm-zip";
import { dropEscapingLinks } from "@dbbkp/backup";

export class UnsafeArchiveError extends Error {}

/** Limits for an uploaded project. The sizes are the unpacked sizes the archive declares; unpacking never writes more. */
export const ZIP_LIMITS = {
  entries: Number(process.env.DK_ZIP_MAX_ENTRIES || 50_000),
  totalBytes: Number(process.env.DK_ZIP_MAX_BYTES || 2 * 1024 * 1024 * 1024),
  entryBytes: Number(process.env.DK_ZIP_MAX_ENTRY_BYTES || 512 * 1024 * 1024),
};

/** Pure: what is wrong with an archive's list of entries, or null. Tested on fixed inputs. */
export function zipProblem(entries: Array<{ entryName: string; size: number; isDirectory: boolean }>, sitePath: string, limits = ZIP_LIMITS): string | null {
  if (entries.length > limits.entries) return `The archive has more than ${limits.entries} files and folders.`;
  let total = 0;
  for (const e of entries) {
    const name = e.entryName.replace(/\\/g, "/");
    if (name.includes("\0") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) return "Archive contains an unsafe path";
    const target = path.resolve(sitePath, name);
    if (target !== sitePath && !target.startsWith(sitePath + path.sep)) return "Archive contains an unsafe path";
    if (!e.isDirectory) {
      if (e.size > limits.entryBytes) return `A file in the archive is larger than ${Math.round(limits.entryBytes / 1024 / 1024)} MB when unpacked.`;
      total += e.size;
      if (total > limits.totalBytes) return `The archive is larger than ${Math.round(limits.totalBytes / 1024 / 1024)} MB when unpacked.`;
    }
  }
  return null;
}

/**
 * Unpacks an uploaded project ZIP into an app's folder. Refuses archives with entries that would land
 * outside it, too many entries or too many unpacked bytes (a "zip bomb"), and unwraps the single
 * top-level folder a ZIP of a folder usually has. Links that point outside the folder are removed.
 */
export async function extractProjectZip(zipPath: string, sitePath: string) {
  sitePath = path.resolve(sitePath);
  let zip: AdmZip;
  try {
    zip = new AdmZip(zipPath);
  } catch {
    throw new UnsafeArchiveError("This is not a ZIP file that can be read.");
  }
  const entries = zip.getEntries();
  const problem = zipProblem(entries.map((e) => ({ entryName: e.entryName, size: e.header.size, isDirectory: e.isDirectory })), sitePath);
  if (problem) throw new UnsafeArchiveError(problem);
  await fs.ensureDir(sitePath);
  try {
    zip.extractAllTo(sitePath, true);
  } catch (e: any) {
    await fs.remove(sitePath);
    throw new UnsafeArchiveError(`The archive could not be unpacked: ${String(e?.message ?? e).slice(0, 200)}`);
  }
  await dropEscapingLinks(sitePath);

  const top = (await fs.readdir(sitePath)).filter((n) => n !== "__MACOSX");
  if (top.length === 1 && (await fs.lstat(path.join(sitePath, top[0]))).isDirectory()) {
    const inner = path.join(sitePath, top[0]);
    for (const name of await fs.readdir(inner)) {
      await fs.move(path.join(inner, name), path.join(sitePath, name), { overwrite: true });
    }
    await fs.remove(inner);
  }
}
