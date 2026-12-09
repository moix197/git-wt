import fs from "node:fs";
import path from "node:path";
import { exec, sleep } from "../platform/shell.js";
import { linkAtOrAbove } from "../platform/fs.js";
import { getCommonDir, samePath } from "./config.js";
import { META_FILENAME } from "../constants.js";
import { readJson, updateJson } from "./store.js";
import type { WorktreeInfo, WorktreeMeta, WorktreeMetaStore } from "../types.js";

export function createWorktree(
  worktreePath: string,
  branch: string,
  startRef: string,
): void {
  exec("git", ["worktree", "add", worktreePath, "-b", branch, startRef]);
}

export function addExistingBranch(worktreePath: string, branch: string): void {
  exec("git", ["worktree", "add", worktreePath, branch]);
}

export function listWorktrees(): WorktreeInfo[] {
  const output = exec("git", ["worktree", "list", "--porcelain"]);
  if (!output) return [];

  const worktrees: WorktreeInfo[] = [];
  let current: Partial<WorktreeInfo> = {};

  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current.path) worktrees.push(current as WorktreeInfo);
      current = { path: line.slice("worktree ".length), bare: false };
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace("refs/heads/", "");
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "locked" || line.startsWith("locked ")) {
      current.locked = line.length > "locked ".length ? line.slice("locked ".length) : "";
    }
  }
  if (current.path) worktrees.push(current as WorktreeInfo);

  return worktrees;
}

const BASE_CONFIG_KEY = "gitwt-base";

/**
 * Record the base ref a branch was created from (read back by `remove`).
 * Parallel git-wt runs write `.git/config` at the same time; git fails fast on
 * its lock (and on Windows readers can fail during the rename), so retry: the
 * write is idempotent.
 */
export function recordBase(branch: string, base: string, cwd?: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      exec("git", ["config", `branch.${branch}.${BASE_CONFIG_KEY}`, base], { cwd });
      return;
    } catch (err) {
      if (attempt >= 40) throw err;
      sleep(25 + Math.floor(Math.random() * 50));
    }
  }
}

function refExists(ref: string, cwd?: string): boolean {
  try {
    exec("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd });
    return true;
  } catch {
    return false;
  }
}

/**
 * Work out the base a branch should be merged into. Order: recorded git config,
 * legacy git-wt meta `from`, user config `baseBranch`, origin/HEAD, main/master.
 */
export function resolveBase(branch: string, configBase?: string): string | undefined {
  const candidates: (string | undefined)[] = [];
  try {
    candidates.push(exec("git", ["config", "--get", `branch.${branch}.${BASE_CONFIG_KEY}`]));
  } catch {
    // not recorded
  }
  candidates.push(getWorktreeMeta(branch)?.from, configBase);
  try {
    candidates.push(
      exec("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).replace(/^origin\//, ""),
    );
  } catch {
    // no origin/HEAD
  }
  candidates.push("main", "master");
  return candidates.find((c) => c && refExists(c));
}

/** True if `branch` is fully merged into `base` (or into origin/<base>). No new commits counts as merged. */
export function isMerged(branch: string, base: string): boolean {
  const tips = [base];
  if (!base.startsWith("origin/") && refExists(`origin/${base}`)) tips.push(`origin/${base}`);
  return tips.some((tip) => {
    try {
      exec("git", ["merge-base", "--is-ancestor", branch, tip]);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * The `<common>/worktrees/<id>` admin dir registered for `worktreePath`: the
 * one whose `gitdir` file points at `<worktreePath>/.git`. Found by reading
 * the `gitdir` files, so it works when the worktree directory or its `.git`
 * file is gone. Only direct children of `<common>/worktrees` are considered.
 */
export function findAdminDir(commonDir: string, worktreePath: string): string | undefined {
  const root = path.join(commonDir, "worktrees");
  let ids: fs.Dirent[];
  try {
    ids = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const id of ids) {
    if (!id.isDirectory()) continue;
    const admin = path.join(root, id.name);
    let gitdir: string;
    try {
      gitdir = fs.readFileSync(path.join(admin, "gitdir"), "utf-8").trim();
    } catch {
      continue;
    }
    // Relative with `worktree.useRelativePaths`: relative to the admin dir.
    const dotGit = gitdir ? path.resolve(admin, gitdir) : "";
    if (dotGit && path.basename(dotGit) === ".git" && samePath(path.dirname(dotGit), worktreePath)) {
      return admin;
    }
  }
  return undefined;
}

/**
 * What is at a registered worktree's path, as far as removing it goes:
 *  - `missing`: nothing; only the registration is left
 *  - `ok`: this repository's worktree, registered for this entry
 *  - `no-git`: a directory without a usable `.git` of its own (e.g. a
 *    half-finished removal); its contents cannot be checked
 *  - `foreign`: it has a `.git` that belongs to another repository or another
 *    worktree; it must never be touched, not even with --force
 *
 * `git -C <dir>` walks up to parent directories, so git's answers are only
 * trusted when git resolves the path to itself, with this repository's common
 * dir and this entry's admin dir.
 */
export type WorktreeIdentity =
  | { kind: "missing"; adminDir?: string }
  | { kind: "ok"; adminDir: string }
  | { kind: "no-git"; adminDir?: string; detail: string }
  | { kind: "foreign"; adminDir?: string; detail: string };

export function inspectWorktree(worktreePath: string, commonDir: string = getCommonDir()): WorktreeIdentity {
  const adminDir = findAdminDir(commonDir, worktreePath);
  if (!fs.existsSync(worktreePath)) return { kind: "missing", adminDir };

  const dotGit = path.join(worktreePath, ".git");
  let dotGitStat: fs.Stats;
  try {
    dotGitStat = fs.lstatSync(dotGit);
  } catch {
    return {
      kind: "no-git",
      adminDir,
      detail: `${worktreePath} has no .git file (missing or broken), so its changes cannot be checked`,
    };
  }

  let common = "";
  let gitDir = "";
  let top = "";
  try {
    [common, gitDir, top] = exec("git", [
      "-C", worktreePath, "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir", "--show-toplevel",
    ]).split(/\r?\n/);
  } catch {
    // git cannot read it: decided below from the .git file itself
  }

  if (common && gitDir && top) {
    if (samePath(top, worktreePath) && samePath(common, commonDir) && adminDir && samePath(gitDir, adminDir)) {
      return { kind: "ok", adminDir };
    }
    const owner = !samePath(common, commonDir)
      ? `it belongs to another repository (${common})`
      : !samePath(top, worktreePath)
        ? `git resolves it to ${top}`
        : `it is a different worktree of this repository (${gitDir})`;
    return { kind: "foreign", adminDir, detail: owner };
  }

  // A `.git` file that still points at this entry's admin dir, but git cannot
  // use it: ours, just broken.
  if (dotGitStat.isFile() && adminDir) {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, "utf-8"));
    if (m && samePath(path.resolve(worktreePath, m[1]), adminDir)) {
      return {
        kind: "no-git",
        adminDir,
        detail: `git cannot read ${worktreePath} (its .git file is broken), so its changes cannot be checked`,
      };
    }
  }
  return { kind: "foreign", adminDir, detail: `its .git does not point at this worktree's registration` };
}

/** The message for a `foreign` identity (remove and merge refuse it, --force included). */
export function foreignMessage(branch: string, worktreePath: string, detail: string): string {
  return (
    `Error: ${worktreePath} is not this worktree of '${branch}' (${detail}).\n` +
    `It was left alone. --force does not override this.\n` +
    `The registration of '${branch}' is stale. To drop it, move that directory elsewhere, then run\n` +
    `  git worktree prune`
  );
}

/**
 * Uncommitted changes in a worktree, including untracked files, as
 * `XY path` (`XY orig -> path` for renames). Content that lies under a
 * symlink/junction at any depth (shared dirs) is skipped: it belongs to the
 * link target, which removal never touches. Callers must have checked
 * inspectWorktree() first.
 */
export function getDirtyEntries(worktreePath: string): string[] {
  // -z: no quoting/escaping of paths; renames come as "XY new\0orig\0".
  const out = execRaw(["-C", worktreePath, "status", "--porcelain", "-z", "--untracked-files=all"]);
  const tokens = out.split("\0");
  const entries: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.length < 4) continue;
    const xy = t.slice(0, 2);
    const file = t.slice(3);
    let orig: string | undefined;
    if (/[RC]/.test(xy)) orig = tokens[++i];
    const underLink = (rel: string) => linkAtOrAbove(worktreePath, rel) !== null;
    const owned = underLink(file) && (orig === undefined || underLink(orig));
    if (owned) continue;
    entries.push(orig !== undefined ? `${xy} ${orig} -> ${file}` : `${xy} ${file}`);
  }
  return entries;
}

function execRaw(args: string[]): string {
  // Untrimmed: trimming would eat the leading space of the first porcelain line.
  return exec("git", args, { raw: true });
}

/**
 * Drop this worktree's registration and nothing else (unlike
 * `git worktree prune`, which drops every stale entry). Call only once the
 * directory is gone: `git worktree remove --force` is used while git still
 * recognises the entry; otherwise the entry's own admin dir is deleted, after
 * checking it is a direct child of `<common>/worktrees`.
 */
export function unregisterWorktree(worktreePath: string, adminDir: string | undefined, commonDir: string): void {
  if (fs.existsSync(worktreePath)) {
    throw new Error(`${worktreePath} still exists; not unregistering it`);
  }
  try {
    exec("git", ["worktree", "remove", "--force", worktreePath]);
    return;
  } catch {
    // git no longer recognises it: fall through
  }
  const admin = adminDir ?? findAdminDir(commonDir, worktreePath);
  if (!admin || !fs.existsSync(admin)) return;
  const worktreesDir = path.join(commonDir, "worktrees");
  if (!samePath(path.dirname(admin), worktreesDir) || fs.lstatSync(admin).isSymbolicLink()) {
    throw new Error(`${admin} is not a worktree admin dir inside ${worktreesDir}; not deleting it`);
  }
  fs.rmSync(admin, { recursive: true, force: true });
}

// --- Metadata store (lives in main worktree's .git/) ---

function getMetaPath(): string {
  const gitDir = getCommonDir();
  return path.join(gitDir, META_FILENAME);
}

const emptyMeta = (): WorktreeMetaStore => ({ worktrees: {} });

export function loadMeta(): WorktreeMetaStore {
  const store = readJson(getMetaPath(), emptyMeta);
  return store && typeof store.worktrees === "object" && store.worktrees ? store : emptyMeta();
}

/** Locked read-modify-write of the meta store (safe against parallel git-wt runs). */
function updateMeta(mutate: (store: WorktreeMetaStore) => void): void {
  updateJson(getMetaPath(), emptyMeta, (store) => {
    if (!store.worktrees || typeof store.worktrees !== "object") store.worktrees = {};
    mutate(store);
  });
}

export function saveWorktreeMeta(meta: WorktreeMeta): void {
  updateMeta((store) => {
    store.worktrees[meta.branch] = meta;
  });
}

export function getWorktreeMeta(branch: string): WorktreeMeta | undefined {
  const store = loadMeta();
  return store.worktrees[branch];
}

export function removeWorktreeMeta(branch: string): void {
  updateMeta((store) => {
    delete store.worktrees[branch];
  });
}

export function sanitizeBranchForDir(branch: string): string {
  return branch.replace(/\//g, "--");
}
