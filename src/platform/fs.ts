import fs from "node:fs";
import path from "node:path";
import { exec } from "./shell.js";

/**
 * Detect whether a path is an NTFS junction or symlink.
 */
export function isJunction(targetPath: string): boolean {
  try {
    const stats = fs.lstatSync(targetPath);
    return stats.isSymbolicLink();
  } catch {
    return false;
  }
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Find every `node_modules` directory under `dir` (root and nested workspace
 * packages). Never descends into links, into `.git`, or into node_modules itself.
 */
export function findNodeModules(dir: string): string[] {
  const found: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.name === "node_modules") {
      found.push(fullPath);
    } else if (entry.name !== ".git" && entry.isDirectory() && !isLink(fullPath)) {
      found.push(...findNodeModules(fullPath));
    }
  }
  return found;
}

/**
 * Delete all node_modules directories directly with fs.rmSync (no per-entry
 * walk). If a node_modules is itself a link, only the link is removed.
 * fs.rmSync unlinks junctions/symlinks inside the tree without following them
 * (verified by tests/platform/fs.test.ts).
 */
export function removeNodeModules(dir: string): void {
  for (const nm of findNodeModules(dir)) {
    if (isLink(nm)) {
      fs.unlinkSync(nm);
    } else {
      fs.rmSync(nm, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

/**
 * Walk a directory and unlink all junctions/symlinks before recursive delete.
 * Never descends into a link (its target is not ours to touch) nor into
 * node_modules (handled separately by removeNodeModules).
 */
export function removeSymlinksFirst(dir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    // lstat (not Dirent) is authoritative: junctions may look like directories.
    if (isLink(fullPath)) {
      fs.unlinkSync(fullPath);
    } else if (entry.isDirectory() && entry.name !== "node_modules") {
      removeSymlinksFirst(fullPath);
    }
  }
}

/**
 * Safely remove a directory, in this order:
 *  1. rmSync every node_modules (root + nested) directly
 *  2. unlink remaining junctions/symlinks (never following them)
 *  3. remove the directory itself
 * A link target is never deleted or emptied.
 */
export function safeRemoveDir(dir: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) {
    fs.unlinkSync(dir);
    return;
  }

  removeNodeModules(dir);
  removeSymlinksFirst(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * Create a symlink. On Windows, uses 'junction' type for directories
 * (no admin privileges needed). On Unix, uses regular symlinks.
 */
export function safeSymlink(target: string, link: string): void {
  const resolvedTarget = path.resolve(target);

  // Ensure parent directory exists
  const linkDir = path.dirname(link);
  if (!fs.existsSync(linkDir)) {
    fs.mkdirSync(linkDir, { recursive: true });
  }

  // Remove existing entry at link path — may be tracked in git and materialized
  // by `git worktree add`, or a stale symlink from a prior run.
  try {
    const existing = fs.lstatSync(link);
    if (existing.isSymbolicLink() || existing.isFile()) {
      fs.unlinkSync(link);
    } else if (existing.isDirectory()) {
      safeRemoveDir(link);
    }
  } catch {
    // Doesn't exist — nothing to remove
  }

  if (process.platform === "win32") {
    const stats = fs.statSync(resolvedTarget);
    if (stats.isDirectory()) {
      // Use junction for directories on Windows — no admin needed
      fs.symlinkSync(resolvedTarget, link, "junction");
    } else {
      try {
        fs.symlinkSync(resolvedTarget, link, "file");
      } catch (err) {
        // File symlinks on Windows require admin or Developer Mode.
        // Fall back to copying so the file still lands in the worktree.
        if ((err as NodeJS.ErrnoException).code === "EPERM") {
          fs.copyFileSync(resolvedTarget, link);
        } else {
          throw err;
        }
      }
    }
  } else {
    fs.symlinkSync(resolvedTarget, link);
  }
}
