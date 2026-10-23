import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

/** Replace a file atomically so a crash cannot leave half-written JSON/config. */
export function writeFileAtomic(path: string, data: string, options?: { mode?: number }): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { encoding: "utf8", ...(options?.mode === undefined ? {} : { mode: options.mode }) });
    renameSync(temp, path);
  } catch (err) {
    try { unlinkSync(temp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}
