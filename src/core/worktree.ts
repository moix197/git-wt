import fs from "node:fs";
import path from "node:path";
import { exec } from "../platform/shell.js";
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

  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current.path) worktrees.push(current as WorktreeInfo);
      current = { path: line.slice("worktree ".length), bare: false };
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace("refs/heads/", "");
    } else if (line === "bare") {
      current.bare = true;
    }
  }
  if (current.path) worktrees.push(current as WorktreeInfo);

  return worktrees;
}

export function removeWorktree(worktreePath: string): void {
  exec("git", ["worktree", "remove", worktreePath, "--force"]);
}

// --- Metadata store (lives in main worktree's .git/) ---

function getMetaPath(): string {
  const gitDir = exec("git", ["rev-parse", "--git-common-dir"]);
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
