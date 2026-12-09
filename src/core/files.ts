import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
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

/** The environment for git in a scratch repository: pathspec variables gone, and nothing pointing git at another repository. */
function scratchEnv(): NodeJS.ProcessEnv {
  const env = pathspecEnv();
  for (const k of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i.test(k)) {
      delete env[k];
    }
  }
  return env;
}

/** Run git, returning stdout as a Buffer; `ok` lists the exit codes that are not failures. Throws otherwise. */
function gitBuffer(args: string[], opts: { env?: NodeJS.ProcessEnv; input?: Buffer | string; ok?: number[] } = {}): Buffer {
  const r = spawnSync("git", args, {
    env: opts.env ?? pathspecEnv(),
    input: opts.input,
    maxBuffer: 1024 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (r.error) throw r.error;
  if (!(opts.ok ?? [0]).includes(r.status ?? -1)) {
    throw new Error(`git ${args[0] === "-C" ? args[2] : args[0]} failed (${r.status}): ${String(r.stderr).trim()}`);
  }
  return r.stdout;
}

/**
 * For a link at `rel` (forward slashes): a commit in HISTORY with a version of
 * a `.gitignore` that applies to `rel` (the root one, or the one in a proper
 * ancestor directory of it, any case) under which `rel` itself can be NOT
 * ignored even with the exact `/rel` line in `info/exclude`; null if there is
 * none, undefined if git cannot tell.
 *
 * Why only `rel` itself matters: every `.gitignore` outranks `info/exclude`,
 * and among `.gitignore` files the deepest one with a matching pattern decides
 * (its last matching pattern). So with the `/rel` line present, `rel` is
 * ignored in a checkout unless some `.gitignore` there has a negation as its
 * last pattern matching `rel` (an excluded ancestor only makes it more
 * ignored). And git never looks inside an ignored directory: nothing under it
 * can be re-included, staged, stashed or cleaned (`!*.json` under an excluded
 * `data` re-includes nothing). Versions of a `.gitignore` INSIDE the linked
 * directory need no check: they can only match paths under `rel`, which is
 * ignored as a whole, and none exists anyway, because no commit in HISTORY
 * tracks anything under `rel` (trackedInHistory, checked first).
 *
 * Every distinct blob found at one of those paths, in any commit of HISTORY
 * (`log --raw` with `--diff-merges=separate --root --full-history` lists each
 * blob in the commit that introduces it, merge resolutions and stash
 * untracked-file commits included), that contains a `!` at all, is evaluated
 * by real git, in isolation, in a scratch repository: the blob as `.gitignore`
 * at its depth, ending with extra lines that re-include every directory
 * between it and `rel` (so an ancestor it excludes cannot hide a negation
 * matching `rel`, which a deeper `.gitignore` in the same commit could
 * re-include), `rel` present on disk as a directory and, separately, as a
 * file, the `/rel` line in `info/exclude`, `check-ignore --no-index -v` with
 * `core.ignorecase` both true and false. Any probe that is not positively
 * ignored blocks the link. Two control probes (one that must be re-included,
 * one that must be ignored) make an unexpected answer from git fail closed.
 */
export function gitignoreReincludes(
  worktreePath: string,
  rel: string,
): { gitignore: string; commit: string } | null | undefined {
  if (!isOwnTop(worktreePath)) return undefined;
  const parts = rel.split("/");
  const candidates: { level: string; gitignore: string; blob: string; commit: string }[] = [];
  try {
    for (let i = 0; i < parts.length; i++) {
      const level = parts.slice(0, i).join("/");
      const gitignore = level ? `${level}/.gitignore` : ".gitignore";
      const out = gitBuffer([
        "-C", worktreePath, "-c", "core.quotepath=true", "log", ...HISTORY,
        "--diff-merges=separate", "--root", "--no-renames", "--raw", "--no-abbrev", "--no-color",
        "--no-show-signature", "--no-ext-diff", "--format=%H",
        "--", literalPathspec(gitignore), excludeBelowPathspec(gitignore),
      ]).toString("utf-8");
      const seen = new Set<string>();
      let commit = "";
      for (const line of out.split("\n")) {
        if (/^[0-9a-f]{40,64}$/.test(line)) {
          commit = line;
          continue;
        }
        const m = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) /.exec(line);
        if (!m || !commit || /^0+$/.test(m[2]) || seen.has(m[2])) continue;
        // 100644/100755 files and 120000 symlinks (git does not read a symlinked .gitignore; checking its text is merely conservative).
        if (!["100644", "100755", "120000"].includes(m[1])) continue;
        seen.add(m[2]);
        candidates.push({ level, gitignore, blob: m[2], commit });
      }
    }
  } catch {
    return undefined;
  }
  if (candidates.length === 0) return null;

  // Read every candidate blob in one call; only one containing a `!` can negate anything.
  let contents: Buffer[];
  try {
    const out = gitBuffer(["-C", worktreePath, "cat-file", "--batch"], {
      input: candidates.map((c) => `${c.blob}\n`).join(""),
    });
    contents = [];
    let pos = 0;
    for (const c of candidates) {
      const nl = out.indexOf(0x0a, pos);
      const header = out.subarray(pos, nl).toString("utf-8").split(" ");
      if (nl < 0 || header[0] !== c.blob || header.length !== 3) return undefined;
      const size = Number(header[2]);
      contents.push(out.subarray(nl + 1, nl + 1 + size));
      pos = nl + 1 + size + 1;
    }
  } catch {
    return undefined;
  }
  const negating = candidates.map((c, i) => ({ ...c, content: contents[i] })).filter((c) => c.content.includes(0x21));
  if (negating.length === 0) return null;

  let scratch: string | undefined;
  try {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "git-wt-ignore-"));
    const env = scratchEnv();
    gitBuffer(["-C", scratch, "init", "-q"], { env });
    const exclude: string[] = [];
    const probes: { path: string; expectIgnored?: boolean; candidate?: number }[] = [];
    // Controls: `c/x` re-included by a negation, `i/x` ignored by info/exclude alone.
    fs.mkdirSync(path.join(scratch, "c", "x"), { recursive: true });
    fs.writeFileSync(path.join(scratch, "c", ".gitignore"), "!/x\n");
    fs.mkdirSync(path.join(scratch, "i", "x"), { recursive: true });
    exclude.push("/c/x", "/i/x");
    probes.push({ path: "c/x", expectIgnored: false }, { path: "i/x", expectIgnored: true });
    negating.forEach((c, n) => {
      const below = c.level ? parts.slice(c.level.split("/").length) : parts;
      // Re-include each directory between the .gitignore and `rel` (exact, anchored, escaped), after its own lines.
      const reinclude = below.slice(0, -1).map((_, k) => `!/${escapeIgnorePattern(below.slice(0, k + 1).join("/"))}`);
      const sep = c.content.length === 0 || c.content[c.content.length - 1] === 0x0a ? "" : "\n";
      const ignoreFile = Buffer.concat([c.content, Buffer.from(`${sep}${reinclude.map((l) => `${l}\n`).join("")}`)]);
      for (const kind of ["d", "f"]) {
        const prefix = `${kind}${n}`;
        const levelDir = path.join(scratch!, prefix, ...(c.level ? c.level.split("/") : []));
        fs.mkdirSync(levelDir, { recursive: true });
        fs.writeFileSync(path.join(levelDir, ".gitignore"), ignoreFile);
        const target = path.join(scratch!, prefix, ...parts);
        fs.mkdirSync(kind === "d" ? target : path.dirname(target), { recursive: true });
        if (kind === "f") fs.writeFileSync(target, "");
        exclude.push(`/${prefix}/${escapeIgnorePattern(rel)}`);
        probes.push({ path: `${prefix}/${rel}`, candidate: n });
      }
    });
    fs.mkdirSync(path.join(scratch, ".git", "info"), { recursive: true });
    fs.writeFileSync(path.join(scratch, ".git", "info", "exclude"),exclude.map((l) => `${l}\n`).join(""));
    for (const icase of ["true", "false"]) {
      const out = gitBuffer(
        ["-C", scratch, "-c", `core.ignorecase=${icase}`, "check-ignore", "--no-index", "--stdin", "-z", "-v", "-n"],
        { env, input: probes.map((p) => `${p.path}\0`).join(""), ok: [0, 1] },
      )
        .toString("utf-8")
        .split("\0");
      // -z -v -n: <source> NUL <line> NUL <pattern> NUL <path> NUL, one record per probe, in order.
      if (out.length < probes.length * 4) return undefined;
      for (let k = 0; k < probes.length; k++) {
        const [source, , pattern, shown] = out.slice(k * 4, k * 4 + 4);
        if (shown !== probes[k].path) return undefined;
        const ignored = source !== "" && pattern !== "" && !pattern.startsWith("!");
        const p = probes[k];
        if (p.expectIgnored !== undefined) {
          if (ignored !== p.expectIgnored) return undefined;
        } else if (!ignored) {
          const c = negating[p.candidate!];
          return { gitignore: c.gitignore, commit: c.commit };
        }
      }
    }
    return null;
  } catch {
    return undefined;
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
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
 * checkout's copy), or have a `.gitignore` whose negation re-includes it over
 * the exclude line (on that commit it would be untracked, not ignored).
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
  const reinclude = gitignoreReincludes(worktreePath, rel);
  if (reinclude === undefined) return "could not check with git whether any .gitignore in history re-includes it, so it was not linked.";
  if (reinclude) {
    return (
      `commit ${short(reinclude.commit)} has a version of '${reinclude.gitignore}' that can re-include it (a '!' pattern), so it was not linked: ` +
      `.gitignore rules outrank info/exclude, so on such a commit git in the worktree would see the main checkout's files as untracked, ` +
      `and add -A + reset --hard, stash -u or clean could delete them through the link.`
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
 * checkout, never tracked by any commit reachable from any ref or reflog, no
 * parent directory of it tracked as a file by one, and no version of an
 * applicable `.gitignore` in one that can re-include it (see linkRefusal);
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
          // the exact exclude line (which holds on any commit whose .gitignore
          // files do not re-include the path; linkRefusal checked that no
          // commit in history has such a version), then `check-ignore` on
          // the entry itself. Anything else, a failure included, takes it away
          // again; only the entry we just created is unlinked, never anything
          // through it. ensureLinkIgnored returns only once the line is in
          // info/exclude (written now or already there) and throws otherwise,
          // so the current branch's .gitignore alone never keeps a link.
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
 * Make a link created in the worktree ignored on the other branches the
 * worktree may check out, not just the current one: an exact, anchored `/rel`
 * line in `info/exclude`. A branch whose .gitignore lacks the path (an older
 * branch, say) would otherwise see the link as untracked, and `add -A` +
 * `reset --hard` or a checkout back would delete the main checkout's files
 * through it. It also covers a trailing-slash rule (`data/`) that git may not
 * apply to a symlink, which it can treat as a non-directory. Every
 * `.gitignore` outranks it: a negation there that matches the path (`!data/`,
 * `!*\/`) re-includes it. linkRefusal refuses a link when any version of an
 * applicable `.gitignore` in history can do that; one committed later is not
 * guarded.
 *
 * `info/exclude` lives in the COMMON dir, so the line applies to the main
 * checkout and to every worktree, on every branch. It is therefore
 * written only when the path is already ignored in the MAIN checkout (so it
 * can hide nothing of main's that is not hidden already); a path that is not
 * ignored there is never excluded. Idempotent and CRLF-tolerant; the shared
 * file is updated under its lock and replaced atomically.
 *
 * Contract (fail closed): returning at all means the exact line is in
 * `info/exclude` now: true if this call wrote it, false if it was already
 * there. Anything that prevents confirming that (git cannot resolve either
 * checkout or the exclude file, the path is not ignored in main, the file
 * cannot be read or updated) throws, and the caller must remove the link.
 */
export function ensureLinkIgnored(mainRoot: string, worktreePath: string, relPath: string): boolean {
  const rel = relPath.split(path.sep).join("/");
  const git = (cwd: string, args: string[]) => exec("git", ["-C", cwd, ...args]);

  if (!isOwnTop(mainRoot) || !isOwnTop(worktreePath)) {
    throw new Error("git could not resolve the main checkout or the worktree");
  }

  // Must be ignored in the main checkout (exit 0 = ignored; tracked paths are never reported).
  if (!ignoredInMain(mainRoot, rel)) {
    throw new Error("git did not confirm that the main checkout ignores it, so no exclude line was written");
  }

  let excludeFile: string;
  try {
    excludeFile = path.resolve(
      worktreePath,
      git(worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]),
    );
  } catch (err) {
    const why = err instanceof Error ? err.message.split(/\r?\n/)[0] : String(err);
    throw new Error(`git could not locate info/exclude: ${why}`);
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
