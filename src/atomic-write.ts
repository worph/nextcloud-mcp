import * as fs from "fs";

/**
 * Replace a file's content without ever leaving it empty or partial: write a
 * temporary file next to it, then rename it over the original. A write that
 * fails (full disk, quota) or a process killed midway keeps the old content.
 *
 * An existing file keeps its permissions unless `forcedMode` is given, and a
 * symlink keeps pointing at the file it names. The temporary name is fixed, so
 * a leftover from a killed process is overwritten by the next write instead of
 * accumulating.
 */
export function writeFileAtomicSync(filePath: string, content: string, forcedMode?: number): void {
  const exists = fs.existsSync(filePath);
  const target = exists ? fs.realpathSync(filePath) : filePath;
  const mode = forcedMode ?? (exists ? fs.statSync(target).mode & 0o777 : undefined);
  const tmp = `${target}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf-8", mode });
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* keep the original error */
    }
    throw err;
  }
}
