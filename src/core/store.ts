import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { sleep } from "../platform/shell.js";

/**
 * Small JSON stores shared by parallel git-wt processes (several sessions may
 * run create/remove against one repository at once).
 *  - writes are atomic: temp file in the same directory, then rename
 *  - read-modify-write is serialised by `<file>.lock` (exclusive create)
 *  - readers never crash on a missing or unreadable file
 */

const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 60_000;
const RETRY_MS = 25;

/** Read and parse `file`; `fallback()` when it is missing or not valid JSON. */
export function readJson<T>(file: string, fallback: () => T): T {
  let raw: string | undefined;
  for (let attempt = 0; raw === undefined; attempt++) {
    try {
      raw = fs.readFileSync(file, "utf-8");
    } catch (err) {
      // Missing: empty store. Anything else (a rename in flight on Windows): retry briefly.
      if ((err as NodeJS.ErrnoException).code === "ENOENT" || attempt >= 20) return fallback();
      sleep(RETRY_MS);
    }
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    console.warn(`Warning: ${file} is not valid JSON; treating it as empty.`);
    return fallback();
  }
}

/** Write `data` as JSON so readers see either the old or the new file, never a partial one. */
export function writeJsonAtomic(file: string, data: unknown): void {
  writeFileAtomic(file, JSON.stringify(data, null, 2));
}

/** Write `content` so readers see either the old or the new file, never a partial one. */
export function writeFileAtomic(file: string, content: string): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, content, "utf-8");
  // On Windows a concurrent reader can briefly block the rename.
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 40 || !(code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // best effort
        }
        throw err;
      }
      sleep(RETRY_MS);
    }
  }
}

/**
 * Take over a lock left behind by a killed process. Two waiters can both see
 * it as stale; deleting it by name would let the slower one delete the lock
 * the faster one has just re-created. Instead it is first renamed to a name
 * unique to this process (only one rename of a given file can succeed), and
 * the renamed file is checked to really be the stale one: if it was a fresh
 * lock created meanwhile, it is put back (hard link, which fails rather than
 * overwrite a newer lock) before the temporary name is removed.
 */
function takeOverStaleLock(lock: string): void {
  const grabbed = `${lock}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    fs.renameSync(lock, grabbed);
  } catch {
    return; // another waiter took it over first, or it was released
  }
  let stale = false;
  try {
    stale = Date.now() - fs.statSync(grabbed).mtimeMs > LOCK_STALE_MS;
  } catch {
    // vanished: nothing to restore
  }
  if (!stale) {
    try {
      fs.linkSync(grabbed, lock);
    } catch {
      // a newer lock exists already (or none can be restored): leave it be
    }
  }
  try {
    fs.unlinkSync(grabbed);
  } catch {
    // best effort
  }
}

/** Run `fn` while holding `<file>.lock`. Waits up to 10 s; takes over a lock older than 60 s. */
export function withLock<R>(file: string, fn: () => R): R {
  const lock = `${file}.lock`;
  const token = `${process.pid} ${randomBytes(6).toString("hex")}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lock, "wx");
    } catch (err) {
      // Held. On Windows a lock whose deletion is still pending gives EPERM/EACCES.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw err;
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;
      } catch {
        // released meanwhile, or being deleted: wait and retry
      }
      if (stale) {
        takeOverStaleLock(lock); // left behind by a killed process
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${lock}. If no other git-wt is running, delete it.`);
      }
      sleep(RETRY_MS);
    }
  }
  try {
    fs.writeSync(fd, token);
    fs.closeSync(fd);
    return fn();
  } finally {
    // Release only our own lock (never one that replaced it after a takeover).
    try {
      if (fs.readFileSync(lock, "utf-8") === token) fs.unlinkSync(lock);
    } catch {
      // already gone
    }
  }
}

/** Locked read-modify-write of a JSON store. */
export function updateJson<T, R = void>(file: string, fallback: () => T, mutate: (data: T) => R): R {
  return withLock(file, () => {
    const data = readJson(file, fallback);
    const result = mutate(data);
    writeJsonAtomic(file, data);
    return result;
  });
}
