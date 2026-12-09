import fs from "node:fs";
import path from "node:path";
import {
  assertWritableInWorktree,
  escapes,
  hasGitComponent,
  isJunction,
  lexicalPath,
  linkAtOrAbove,
  safeSymlink,
  samePath,
  UnsafeWriteError,
} from "../platform/fs.js";
import { exec } from "../platform/shell.js";
import { withLock, writeFileAtomic } from "./store.js";
import type { FileRule } from "../types.js";

/**
 * Expand a glob-like pattern into matching paths relative to repoRoot.
 * Supports simple patterns: "*.ext", "dir/*\/pattern", ".env.*"
 * Does NOT use a full glob library — handles the patterns from our config.
 */
export function expandPattern(pattern: string, repoRoot: string): string[] {
  const parts = pattern.split("/");
  return expandParts(parts, repoRoot, repoRoot);
}

function expandParts(parts: string[], currentDir: string, repoRoot: string): string[] {
  if (parts.length === 0) return [];

  const [first, ...rest] = parts;

  if (first.includes("*")) {
    // Wildcard segment — list directory and match
    if (!fs.existsSync(currentDir)) return [];
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    const regex = new RegExp(
      "^" + first.replace(/\./g, "\\.").replace(/\*/g, ".*") + "$",
    );

    const matches: string[] = [];
    for (const entry of entries) {
      if (regex.test(entry.name)) {
        const fullPath = path.join(currentDir, entry.name);
        if (rest.length === 0) {
          matches.push(fullPath);
        } else {
          matches.push(...expandParts(rest, fullPath, repoRoot));
        }
      }
    }
    return matches;
  }

  // Literal segment
  const fullPath = path.join(currentDir, first);
  if (rest.length === 0) {
    return fs.existsSync(fullPath) ? [fullPath] : [];
  }
  return expandParts(rest, fullPath, repoRoot);
}

/**
 * Verify that a resolved path lies strictly inside the repo root. The root
 * itself is rejected too: a rule for it would replace the whole checkout.
 * Rejects path traversal attacks from crafted configs.
 */
export function isPathSafe(resolvedPath: string, repoRoot: string): boolean {
  const rel = path.relative(path.resolve(repoRoot), path.resolve(resolvedPath));
  return rel !== "" && !escapes(rel);
}

/**
 * A rule pattern must name something strictly inside the checkout: not
 * absolute, and not normalising to the root (`.`, `x/..`) or above it (`..`).
 * It must not name a `.git` either (as any component, any case): the
 * worktree's `.git` file ties it to its own registration; replacing it with
 * main's `.git` would make commits in the worktree move main's branches.
 */
export function isPatternSafe(pattern: string): boolean {
  if (!pattern || path.isAbsolute(pattern) || /^[a-zA-Z]:/.test(pattern) || /^[\\/]/.test(pattern)) return false;
  const norm = path.normalize(pattern).replace(/[\\/]+$/, "");
  if (hasGitComponent(pattern) || hasGitComponent(norm)) return false;
  return norm !== "" && norm !== "." && norm !== ".." && !norm.startsWith(`..${path.sep}`);
}

/**
 * True if an expanded match is, or lies in, a `.git` on either side: the
 * source in main or the destination in the worktree (long names compared, so
 * an 8.3 alias or a wildcard such as `.*` cannot reach it).
 */
function touchesGitDir(source: string, dest: string, repoRoot: string, worktreePath: string): boolean {
  const rel = path.relative(repoRoot, source);
  return (
    hasGitComponent(rel) ||
    hasGitComponent(path.relative(lexicalPath(repoRoot), lexicalPath(source))) ||
    hasGitComponent(path.relative(lexicalPath(worktreePath), lexicalPath(dest)))
  );
}

/** True if the tree at `dir` contains a symlink/junction (not following any). */
function containsLink(dir: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some((e) => {
    const full = path.join(dir, e.name);
    const st = fs.lstatSync(full);
    return st.isSymbolicLink() || (st.isDirectory() && containsLink(full));
  });
}

/**
 * `git -C <dir>` walks up to a parent repository when <dir> has no usable
 * .git: only ask git about directories it resolves to themselves.
 */
function isOwnTop(dir: string): boolean {
  try {
    return samePath(exec("git", ["-C", dir, "rev-parse", "--show-toplevel"]), dir);
  } catch {
    return false;
  }
}

/** process.env without the variables that would turn `:(literal)` pathspec magic off or into globs. */
function pathspecEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) delete env[k];
  return env;
}

/**
 * True if the worktree's index has anything at or under `rel` (forward
 * slashes), false if nothing, undefined if git cannot tell (then the caller
 * must not touch the path). Matched literally, and case-insensitively where
 * the filesystem is (a rule's `.claude` finds a tracked `.Claude` there).
 */
export function trackedInWorktree(worktreePath: string, rel: string): boolean | undefined {
  if (!isOwnTop(worktreePath)) return undefined;
  try {
    const out = exec("git", ["-C", worktreePath, "ls-files", "-z", "--", literalPathspec(rel)], { env: pathspecEnv() });
    return out.length > 0;
  } catch {
    return undefined;
  }
}

const ICASE = process.platform === "win32" || process.platform === "darwin";

/** `rel` as a pathspec matching exactly that path and everything under it (case-insensitively where the filesystem is). */
function literalPathspec(rel: string): string {
  return `:(${ICASE ? "literal,icase" : "literal"})${rel}`;
}

/** A pathspec excluding everything strictly under `rel` (any depth), but not `rel` itself, even when it is a gitlink. */
function excludeBelowPathspec(rel: string): string {
  // Bracket classes, not backslashes: git for Windows turns `\` in a pathspec into `/`.
  const glob = rel.replace(/[\\*?[]/g, (c) => (c === "\\" ? "[\\\\]" : `[${c}]`));
  return `:(${ICASE ? "exclude,glob,icase" : "exclude,glob"})${glob}/**`;
}

/**
 * The commits searched for anything that must never be linked: every ref
 * (branches, tags, refs/stash), every worktree's HEAD, and every reflog entry
 * (including every worktree's HEAD reflog and older stash entries, which only
 * the refs/stash reflog keeps). `--full-history`: without it, a path added on
 * a merged side branch and gone again at the merge is pruned by history
 * simplification and missed.
 */
const HISTORY = ["--all", "--reflog", "--full-history"];

/**
 * The first commit in HISTORY that has anything at or under `rel` in its
 * tree, "" if no commit ever had, undefined if git cannot tell. A directory
 * linked into the worktree is written through by any checkout/reset/rebase/
 * merge that moves to such a commit, so such a path must never be linked.
 */
export function trackedInHistory(worktreePath: string, rel: string): string | undefined {
  if (!isOwnTop(worktreePath)) return undefined;
  try {
    return exec("git", ["-C", worktreePath, "rev-list", ...HISTORY, "-1", "--", literalPathspec(rel)], {
      env: pathspecEnv(),
    });
  } catch {
    return undefined;
  }
}

/**
 * For a nested `rel` (forward slashes): the first proper ancestor that some
 * commit in HISTORY has as a non-directory (file, symlink or gitlink), with a
 * commit whose diff adds, changes or removes it there; null if none, undefined
 * if git cannot tell. Checking out such a commit in the worktree replaces the
 * ancestor directory, removing it recursively through a link below it.
 * Only changes at exactly the ancestor are considered (everything under it is
 * excluded), and a tree-to-tree change never shows an entry at the tree's own
 * path, so a commit is listed only if the ancestor is a non-tree on at least
 * one side of its diff; any commit that has it so is, or descends from, one
 * whose diff introduces it, which the walk reaches.
 */
export function ancestorTrackedAsNonDir(
  worktreePath: string,
  rel: string,
): { ancestor: string; commit: string } | null | undefined {
  if (!isOwnTop(worktreePath)) return undefined;
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i++) {
    const ancestor = parts.slice(0, i).join("/");
    try {
      const commit = exec(
        "git",
        ["-C", worktreePath, "rev-list", ...HISTORY, "-1", "--", literalPathspec(ancestor), excludeBelowPathspec(ancestor)],
        { env: pathspecEnv() },
      );
      if (commit) return { ancestor, commit };
    } catch {
      return undefined;
    }
  }
  return null;
}

/** `git check-ignore` for `rel` in `dir`: true/false, undefined if git cannot tell. */
function checkIgnored(dir: string, rel: string): boolean | undefined {
  if (!isOwnTop(dir)) return undefined;
  try {
    exec("git", ["-C", dir, "check-ignore", "-q", "--", rel], { env: pathspecEnv() });
    return true;
  } catch (err) {
    return (err as { status?: number }).status === 1 ? false : undefined;
  }
}

/**
 * True only if git positively says the main checkout ignores `rel` (forward
 * slashes); a directory is also asked as `rel/`, which a `dir/` pattern
 * matches whatever the entry is.
 */
function ignoredInMain(repoRoot: string, rel: string, isDir?: boolean): boolean {
  if (isDir === undefined) {
    try {
      isDir = fs.statSync(path.join(repoRoot, rel)).isDirectory();
    } catch {
      isDir = false;
    }
  }
  return checkIgnored(repoRoot, rel) === true || (isDir && checkIgnored(repoRoot, `${rel}/`) === true);
}

/**
 * Why a `symlink` rule must not link `rel` (forward slashes) into the
 * worktree, or null if it may. A link is only safe while git in the worktree
 * never writes or deletes through it: the path must be ignored (else `add -A`
 * stages main's files and `reset --hard` or `stash` deletes them through the
 * link), and no commit may track it, or have one of its parent directories as
 * a file (checkout/reset/rebase to it would write into or delete the main
 * checkout's copy).
 * Ignored means ignored in the MAIN checkout (asked as `rel/` for a directory
 * too, so a `dir/` pattern matches whatever the source is). What the
 * worktree's current branch ignores does not count: the worktree can check
 * out any other branch. The caller then always adds an exact exclude line
 * (shared by every worktree and branch) for the link, which can hide nothing
 * main does not already ignore, and checks the created link with
 * `checkIgnored` in the worktree, removing it if that fails.
 */
function linkRefusal(repoRoot: string, worktreePath: string, rel: string, isDir: boolean): string | null {
  if (!ignoredInMain(repoRoot, rel, isDir)) return NOT_IGNORED;
  const short = (commit: string) => {
    try {
      return exec("git", ["-C", worktreePath, "rev-parse", "--short", commit]);
    } catch {
      return commit;
    }
  };
  const commit = trackedInHistory(worktreePath, rel);
  if (commit === undefined) return "could not check with git whether any commit tracks it, so it was not linked.";
  if (commit) {
    return (
      `commit ${short(commit)} tracks it (or something under it), so it was not linked: ` +
      `checking out or resetting to such a commit in the worktree would write into the main checkout's copy.`
    );
  }
  const parent = ancestorTrackedAsNonDir(worktreePath, rel);
  if (parent === undefined) return "could not check with git whether any commit tracks a parent directory of it as a file, so it was not linked.";
  if (parent) {
    return (
      `commit ${short(parent.commit)} adds, changes or removes '${parent.ancestor}' as a file (not a directory), so it was not linked: ` +
      `checking out a commit that has it as a file would delete the main checkout's copy through the link.`
    );
  }
  return null;
}

const NOT_IGNORED =
  "it is not gitignored in the main checkout, so it was not linked (git commands in the worktree would act on the main checkout's files through the link). Add it to .gitignore in the main checkout to share it.";

/**
 * Apply file rules: copy or symlink files from main worktree to new worktree.
 *
 * Only paths that are NOT tracked in the worktree are ever copied or linked
 * (checked per match with `git ls-files`): a tracked path keeps the copy that
 * `git worktree add` checked out, and the rule is skipped with a warning.
 * A `symlink` rule additionally needs the path to be gitignored in the main
 * checkout, never tracked by any commit reachable from any ref or reflog, and
 * no parent directory of it tracked as a file by one (see linkRefusal);
 * otherwise it is skipped with a warning and nothing is created. A created
 * link gets an exact `info/exclude` line and is kept only if git then
 * positively reports it ignored in the worktree.
 *
 * Nothing is ever written, deleted, copied or linked at a destination that is
 * reached through a link: once an earlier rule linked `apps`, `apps/web/data`
 * in the worktree IS main's `apps/web/data`, so a later rule for it is skipped
 * (its content is already shared through the parent link).
 */
export function applyFileRules(
  rules: FileRule[],
  repoRoot: string,
  worktreePath: string,
): void {
  for (const rule of rules) {
    if (!isPatternSafe(rule.pattern)) {
      console.warn(`Skipping unsafe pattern '${rule.pattern}': it must name a path inside the checkout, and not a .git.`);
      continue;
    }
    const sources = expandPattern(rule.pattern, repoRoot);

    for (const source of sources) {
      if (!isPathSafe(source, repoRoot)) {
        console.warn(`Skipping unsafe path: ${source}`);
        continue;
      }

      // Compute relative path from repo root to get destination
      const relPath = path.relative(repoRoot, source);
      const dest = path.join(worktreePath, relPath);
      const shown = relPath.split(path.sep).join("/");

      if (touchesGitDir(source, dest, repoRoot, worktreePath)) {
        console.warn(`Skipping '${shown}' (${rule.strategy}): file rules never touch a .git.`);
        continue;
      }

      // A link above the destination means it lives in the link's target.
      const parentLink = linkAtOrAbove(worktreePath, path.dirname(dest));
      if (parentLink) {
        const via = path.relative(worktreePath, parentLink).split(path.sep).join("/");
        console.warn(`Skipping '${shown}' (${rule.strategy}): '${via}' is already a link, so its content is shared.`);
        continue;
      }

      // Tracked content belongs to the worktree's own checkout. Linking it would
      // let git in the worktree (checkout, stash, clean, commit -a) act on the
      // main checkout's files; copying it would make the fresh worktree dirty.
      const tracked = trackedInWorktree(worktreePath, shown);
      if (tracked !== false) {
        console.warn(
          tracked
            ? `Skipping '${shown}' (${rule.strategy}): it is tracked, so the worktree keeps its own checked-out copy.`
            : `Skipping '${shown}' (${rule.strategy}): could not check with git whether it is tracked in the worktree.`,
        );
        continue;
      }

      try {
        if (rule.strategy === "copy") {
          copyIntoWorktree(source, dest, worktreePath, shown);
        } else if (rule.strategy === "symlink") {
          const isDir = fs.statSync(source).isDirectory();
          const refusal = linkRefusal(repoRoot, worktreePath, shown, isDir);
          if (refusal) {
            console.warn(`Skipping '${shown}' (symlink): ${refusal}`);
            continue;
          }
          safeSymlink(source, dest, worktreePath);
          // The created entry must end up positively ignored in the worktree:
          // the exact exclude line (on every branch), then `check-ignore` on
          // the entry itself. Anything else, a failure included, takes it away
          // again; only the entry we just created is unlinked, never anything
          // through it.
          let verified = false;
          let failure: unknown;
          try {
            ensureLinkIgnored(repoRoot, worktreePath, relPath);
            verified = checkIgnored(worktreePath, shown) === true;
          } catch (err) {
            failure = err;
          } finally {
            if (!verified) unlinkCreated(dest);
          }
          if (failure !== undefined) {
            const msg = failure instanceof Error ? failure.message : String(failure);
            console.warn(`Skipping '${shown}' (symlink): could not make the link ignored in the worktree (${msg}), so it was removed again.`);
          } else if (!verified) {
            console.warn(`Skipping '${shown}' (symlink): ${NOT_IGNORED}`);
          }
        }
      } catch (err) {
        if (!(err instanceof UnsafeWriteError)) throw err;
        console.warn(`Skipping '${shown}' (${rule.strategy}): ${err.message}`);
      }
    }
  }
}

/** Remove the link (or fallback file copy) that safeSymlink created at `dest`: unlink only, never recursing through it. */
function unlinkCreated(dest: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dest);
  } catch {
    return; // nothing there
  }
  if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(dest);
}

function copyIntoWorktree(source: string, dest: string, worktreePath: string, shown: string): void {
  // The parent chain is link-free; a link AT the destination is ours to
  // replace (unlinking never follows it), anything else gets written in place.
  assertWritableInWorktree(worktreePath, dest, true);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  assertWritableInWorktree(worktreePath, dest, true);
  if (isJunction(dest)) fs.unlinkSync(dest);

  if (fs.statSync(source).isDirectory()) {
    // Copying over an existing tree would write through any link inside it.
    if (fs.existsSync(dest) && containsLink(dest)) {
      console.warn(`Skipping '${shown}' (copy): the existing directory in the worktree contains links.`);
      return;
    }
    fs.cpSync(source, dest, { recursive: true });
  } else {
    fs.copyFileSync(source, dest);
  }
}

/**
 * Escape a literal path for use in a gitignore/exclude line: every glob
 * character, `#`, `!`, space and backslash gets a backslash, so the line
 * matches exactly that path and nothing else (and is never a comment or a
 * negation).
 */
export function escapeIgnorePattern(rel: string): string {
  return rel.replace(/[\\*?[\]!# ]/g, (c) => `\\${c}`);
}

/**
 * Make a link created in the worktree ignored on EVERY branch the worktree may
 * check out, not just the current one: an exact, anchored `/rel` line in
 * `info/exclude`. A branch whose .gitignore lacks the path (an older branch,
 * say) would otherwise see the link as untracked, and `add -A` + `reset
 * --hard` or a checkout back would delete the main checkout's files through
 * it. It also covers a trailing-slash rule (`data/`) that git may not apply
 * to a symlink, which it can treat as a non-directory.
 *
 * `info/exclude` lives in the COMMON dir, so the line hides the path in the
 * main checkout and in every worktree, on every branch. It is therefore
 * written only when the path is already ignored in the MAIN checkout (so it
 * can hide nothing of main's that is not hidden already); a path that is not
 * ignored there is never excluded. Idempotent and CRLF-tolerant; the shared
 * file is updated under its lock and replaced atomically. Returns true if the
 * exclude file was modified. Throws if the file cannot be updated.
 */
export function ensureLinkIgnored(mainRoot: string, worktreePath: string, relPath: string): boolean {
  const rel = relPath.split(path.sep).join("/");
  const git = (cwd: string, args: string[]) => exec("git", ["-C", cwd, ...args]);

  if (!isOwnTop(mainRoot) || !isOwnTop(worktreePath)) return false;

  // Must be ignored in the main checkout (exit 0 = ignored; tracked paths are never reported).
  if (!ignoredInMain(mainRoot, rel)) return false;

  let excludeFile: string;
  try {
    excludeFile = path.resolve(
      worktreePath,
      git(worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]),
    );
  } catch {
    return false;
  }

  const line = `/${escapeIgnorePattern(rel)}`;
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  // Shared by every worktree: parallel creates serialise on `<exclude>.lock`
  // and replace the file atomically, so no one reads a half-written file or
  // writes back a stale copy over another run's (or the user's) lines.
  return withLock(excludeFile, () => {
    const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, "utf-8") : "";
    if (existing.split(/\r?\n/).includes(line)) return false;
    const sep = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
    writeFileAtomic(excludeFile, `${existing}${sep}${line}\n`);
    return true;
  });
}
