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

/**
 * Walk a directory and unlink all junctions/symlinks before recursive delete.
 * This prevents NTFS junctions from causing data loss when the parent dir
 * is recursively deleted (rmdir /S follows junctions and deletes real data).
 */
export function removeSymlinksFirst(dir: string): void {
  if (!fs.existsSync(dir)) return;

  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isSymbolicLink()) {
      fs.unlinkSync(fullPath);
    } else if (entry.isDirectory()) {
      // Check if it's a junction (Windows reports junctions as directories, not symlinks,
      // via withFileTypes — but lstat reveals the truth)
      try {
        const stats = fs.lstatSync(fullPath);
        if (stats.isSymbolicLink()) {
          fs.unlinkSync(fullPath);
          continue;
        }
      } catch {
        // If lstat fails, skip
        continue;
      }
      // Recurse into real directories
      removeSymlinksFirst(fullPath);
    }
  }
}

/**
 * Safely remove a directory: unlink all junctions/symlinks first,
 * then perform recursive delete.
 */
export function safeRemoveDir(dir: string): void {
  if (!fs.existsSync(dir)) return;

  removeSymlinksFirst(dir);
  fs.rmSync(dir, { recursive: true, force: true });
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
