import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { exec } from "../platform/shell.js";
import { getCommonDir, samePath } from "./config.js";
import { META_FILENAME } from "../constants.js";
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

/** Record the base ref a branch was created from (read back by `remove`). */
export function recordBase(branch: string, base: string, cwd?: string): void {
  exec("git", ["config", `branch.${branch}.${BASE_CONFIG_KEY}`, base], { cwd });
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
 * Confirm git sees `worktreePath` itself as a work tree root. `git -C <dir>`
 * walks up to parent directories, so with a missing/broken `.git` file every
 * git answer would describe some OTHER repository. Returns null when OK,
 * otherwise a message explaining why git's answers cannot be trusted.
 */
export function verifyWorktreeRoot(worktreePath: string): string | null {
  let top: string;
  try {
    top = exec("git", ["-C", worktreePath, "rev-parse", "--show-toplevel"]);
  } catch {
    top = "";
  }
  if (top && samePath(top, worktreePath)) return null;
  return (
    `git does not recognize ${worktreePath} as a worktree root ` +
    (top ? `(it resolves to ${top}) ` : "") +
    `- its .git file is missing or broken, so its changes cannot be checked`
  );
}

/** True if `rel` (relative to root) is a link or lies under a link inside root. */
function isUnderLink(root: string, rel: string): boolean {
  let cur = root;
  for (const part of rel.split("/").filter(Boolean)) {
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return false; // does not exist (deleted): deeper components cannot exist either
    }
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Uncommitted changes in a worktree, including untracked files, as
 * `XY path` (`XY orig -> path` for renames). Content that lies under a
 * symlink/junction at any depth (shared dirs) is skipped: it belongs to the
 * link target, which removal never touches. Callers must have checked
 * verifyWorktreeRoot() first.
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
    const owned = isUnderLink(worktreePath, file) && (orig === undefined || isUnderLink(worktreePath, orig));
    if (owned) continue;
    entries.push(orig !== undefined ? `${xy} ${orig} -> ${file}` : `${xy} ${file}`);
  }
  return entries;
}

function execRaw(args: string[]): string {
  // exec() trims, which would eat the leading space of the first porcelain line.
  return execFileSync("git", args, { encoding: "utf-8", stdio: "pipe" });
}

export function removeWorktree(worktreePath: string): void {
  exec("git", ["worktree", "remove", worktreePath, "--force"]);
}

// --- Metadata store (lives in main worktree's .git/) ---

function getMetaPath(): string {
  const gitDir = getCommonDir();
  return path.join(gitDir, META_FILENAME);
}

export function loadMeta(): WorktreeMetaStore {
  const metaPath = getMetaPath();
  if (!fs.existsSync(metaPath)) {
    return { worktrees: {} };
  }
  return JSON.parse(fs.readFileSync(metaPath, "utf-8"));
}

export function saveMeta(store: WorktreeMetaStore): void {
  const metaPath = getMetaPath();
  fs.writeFileSync(metaPath, JSON.stringify(store, null, 2), "utf-8");
}

export function saveWorktreeMeta(meta: WorktreeMeta): void {
  const store = loadMeta();
  store.worktrees[meta.branch] = meta;
  saveMeta(store);
}

export function getWorktreeMeta(branch: string): WorktreeMeta | undefined {
  const store = loadMeta();
  return store.worktrees[branch];
}

export function removeWorktreeMeta(branch: string): void {
  const store = loadMeta();
  delete store.worktrees[branch];
  saveMeta(store);
}

export function sanitizeBranchForDir(branch: string): string {
  return branch.replace(/\//g, "--");
}
