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

/** Canonical form of a path for comparison: real path (8.3 names and links resolved), case-folded on Windows. */
export function canonicalPath(p: string): string {
  let r = path.resolve(p);
  try {
    r = fs.realpathSync.native(r);
  } catch {
    // does not exist (yet): compare the resolved path
  }
  return process.platform === "win32" ? r.toLowerCase() : r;
}

export function samePath(a: string, b: string): boolean {
  return canonicalPath(a) === canonicalPath(b);
}

/** True if `p` is `root` or inside it (canonical comparison). */
export function isPathInside(p: string, root: string): boolean {
  const c = canonicalPath(p);
  const r = canonicalPath(root);
  return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function components(abs: string): { root: string; parts: string[] } {
  const { root } = path.parse(abs);
  return { root, parts: abs.slice(root.length).split(/[\\/]+/).filter(Boolean) };
}

/**
 * Comparison form of a path that names the same directory ENTRY, not where it
 * leads: absolute, normalised separators, no trailing separator, 8.3 short
 * names expanded and case folded on Windows, but no symlink/junction is ever
 * followed (expansion stops at the first link; the rest is kept as written).
 * Two different link-reached paths into one directory stay different.
 */
export function lexicalPath(p: string): string {
  const { root, parts } = components(path.resolve(p));
  let cur = root;
  let i = 0;
  for (; i < parts.length; i++) {
    const next = path.join(cur, parts[i]);
    try {
      if (fs.lstatSync(next).isSymbolicLink()) break;
      cur = fs.realpathSync.native(next); // `cur` has no link, `next` is not one: only names are expanded
    } catch {
      break;
    }
  }
  const out = path.join(cur, ...parts.slice(i));
  return process.platform === "win32" ? out.toLowerCase() : out;
}

/** The first strict ancestor of `p` that is a symlink/junction, or null (lstat only, never followed). */
export function linkedAncestor(p: string): string | null {
  const { root, parts } = components(path.resolve(p));
  let cur = root;
  for (const part of parts.slice(0, -1)) {
    cur = path.join(cur, part);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return cur;
    } catch {
      return null;
    }
  }
  return null;
}

/** True if `p` itself is a symlink/junction (not followed). */
export function isLinkPath(p: string): boolean {
  return isLink(p);
}

/**
 * True if any component of `p` names `.git` (case-insensitive; on Windows
 * also `.git.` / `.git ` which the filesystem treats as `.git`).
 */
export function hasGitComponent(p: string): boolean {
  return p.split(/[\\/]+/).some((part) => {
    let n = part.toLowerCase();
    if (process.platform === "win32") n = n.replace(/[. ]+$/, "");
    return n === ".git";
  });
}

export type LstatFn = (p: string) => { isSymbolicLink(): boolean };

/**
 * The first path at or above `target` and strictly below `root` that is a
 * symlink/junction, or null if there is none. `target` may be absolute or
 * relative to `root`. Every component is lstat-ed (never followed), so a link
 * anywhere on the way means writing/deleting at `target` would land in the
 * link's target, i.e. outside the worktree. A missing component ends the walk
 * (nothing deeper can exist). A target that is not below `root` at all is
 * returned as-is: callers must treat it as unsafe.
 */
export function linkAtOrAbove(root: string, target: string, lstat: LstatFn = fs.lstatSync): string | null {
  const rel = path.relative(path.resolve(root), path.resolve(root, target));
  if (rel === "") return null;
  if (escapes(rel)) return path.resolve(root, target);
  let cur = path.resolve(root);
  for (const part of rel.split(/[\\/]+/).filter(Boolean)) {
    cur = path.join(cur, part);
    try {
      if (lstat(cur).isSymbolicLink()) return cur;
    } catch {
      return null;
    }
  }
  return null;
}

/** `rel` (from path.relative) leaves its base: `..`, `../x` or another drive. */
export function escapes(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/** A destination refused by assertWritableInWorktree (callers skip it with a warning). */
export class UnsafeWriteError extends Error {}

/**
 * Throw unless `dest` may be written/deleted as part of the worktree `root`:
 * strictly inside it, no link at any component below it (the last one is
 * checked too unless `allowLinkAtDest`), and the real parent directory lies
 * inside the real worktree. Defence in depth for every create-time write.
 */
export function assertWritableInWorktree(root: string, dest: string, allowLinkAtDest = false): void {
  const rel = path.relative(path.resolve(root), path.resolve(dest));
  if (rel === "" || escapes(rel)) {
    throw new UnsafeWriteError(`refusing to write ${dest}: not inside the worktree ${root}`);
  }
  // The worktree's `.git` (and anything below a `.git`) is git's, never a file rule's;
  // the long-name form catches 8.3 aliases such as `GIT~1`.
  if (hasGitComponent(rel) || hasGitComponent(path.relative(lexicalPath(root), lexicalPath(dest)))) {
    throw new UnsafeWriteError(`refusing to write ${dest}: it is or lies inside a .git`);
  }
  const link = linkAtOrAbove(root, allowLinkAtDest ? path.dirname(dest) : dest);
  if (link) throw new UnsafeWriteError(`refusing to write ${dest}: ${link} is a link`);
  const parent = path.dirname(path.resolve(dest));
  if (fs.existsSync(parent) && !isPathInside(parent, root)) {
    throw new UnsafeWriteError(`refusing to write ${dest}: its directory resolves outside the worktree ${root}`);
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
 * Create a symlink at `link` inside the worktree `root`. On Windows, uses
 * 'junction' type for directories (no admin privileges needed). On Unix,
 * uses regular symlinks.
 *
 * Whatever already sits at `link` is replaced, so `link` must be strictly
 * inside `root` with no link among its ancestors (checked here, throws
 * otherwise): an existing directory is only ever removed when it really is
 * part of the worktree, never through a link into another checkout.
 */
export function safeSymlink(target: string, link: string, root: string): void {
  const resolvedTarget = path.resolve(target);

  assertWritableInWorktree(root, link, true);
  // Ensure parent directory exists
  const linkDir = path.dirname(link);
  if (!fs.existsSync(linkDir)) {
    fs.mkdirSync(linkDir, { recursive: true });
  }
  assertWritableInWorktree(root, link, true);

  // Remove an existing entry at the link path (a stale link from a prior run,
  // or an untracked leftover: applyFileRules never links over a tracked path).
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
