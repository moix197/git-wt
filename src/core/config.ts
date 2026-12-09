import fs from "node:fs";
import path from "node:path";
import { exec } from "../platform/shell.js";
import { CONFIG_FILENAME, DEFAULT_CONFIG } from "../constants.js";
import type { GitWtConfig, PortsConfig } from "../types.js";

type UserConfig = Omit<Partial<GitWtConfig>, "ports"> & {
  ports?: boolean | Partial<PortsConfig>;
};

/**
 * Absolute path of the git common dir (the main checkout's `.git`), correct
 * from the main checkout, a linked worktree, or any subdirectory of either.
 */
export function getCommonDir(cwd?: string): string {
  return path.resolve(
    exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd }),
  );
}

/** An error whose message is meant for the user as-is (no stack trace). */
export class UserError extends Error {}

function gitOut(args: string[], cwd?: string): string | undefined {
  try {
    return exec("git", args, { cwd });
  } catch {
    return undefined;
  }
}

/**
 * Root of the MAIN checkout (not the current linked worktree). Config,
 * file-rule sources and `worktreeDir` are resolved against it.
 *
 * The common dir is not always `<main>/.git`: in a submodule it is
 * `<super>/.git/modules/<name>`, with `--separate-git-dir` it is anywhere.
 * `git worktree list` does not help there either (it prints the common dir
 * as the main worktree's path), so resolve in this order:
 *  1. we are in the main worktree itself: `--show-toplevel`
 *  2. `core.worktree` of the common dir (set for submodules)
 *  3. the common dir is literally `<main>/.git`: its parent
 * Otherwise (separate git dir, run from a linked worktree) the main checkout
 * cannot be located and we say so instead of guessing.
 */
export function getRepoRoot(cwd?: string): string {
  const commonDir = getCommonDir(cwd);

  const list = gitOut(["worktree", "list", "--porcelain"], cwd) ?? "";
  const firstEntry = list.split(/\r?\n\r?\n/)[0] ?? "";
  if (firstEntry.split(/\r?\n/).includes("bare")) {
    throw new UserError(
      `This is a bare repository (${commonDir}); git-wt needs a main checkout with a working tree.`,
    );
  }

  const gitDirRaw = gitOut(["rev-parse", "--path-format=absolute", "--git-dir"], cwd);
  const inMain = gitDirRaw !== undefined && samePath(path.resolve(gitDirRaw), commonDir);
  if (inMain && gitOut(["rev-parse", "--is-inside-work-tree"], cwd) === "true") {
    const top = gitOut(["rev-parse", "--show-toplevel"], cwd);
    if (top) return path.resolve(top);
  }

  const coreWorktree = gitOut(["config", "--file", path.join(commonDir, "config"), "--get", "core.worktree"]);
  if (coreWorktree) return path.resolve(commonDir, coreWorktree);

  if (path.basename(commonDir).toLowerCase() === ".git") return path.dirname(commonDir);

  throw new UserError(
    `Cannot locate the main checkout from here: the git directory (${commonDir}) is not inside it ` +
      `(separate git dir?). Run git-wt from the main checkout.`,
  );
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

export function loadConfig(repoRoot?: string): GitWtConfig {
  const root = repoRoot ?? getRepoRoot();
  const configPath = path.join(root, CONFIG_FILENAME);

  if (!fs.existsSync(configPath)) {
    return { ...DEFAULT_CONFIG };
  }

  const raw = fs.readFileSync(configPath, "utf-8");
  const userConfig = JSON.parse(raw) as UserConfig;

  // `ports: false` disables port rewriting; `ports: true` keeps defaults.
  let ports: PortsConfig;
  if (userConfig.ports === false) {
    ports = { ...DEFAULT_CONFIG.ports, enabled: false };
  } else if (userConfig.ports === true || userConfig.ports == null) {
    ports = { ...DEFAULT_CONFIG.ports };
  } else {
    ports = { ...DEFAULT_CONFIG.ports, ...userConfig.ports };
  }

  return {
    worktreeDir: userConfig.worktreeDir ?? DEFAULT_CONFIG.worktreeDir,
    // A user-provided `files` list FULLY replaces the defaults (no merging).
    files: userConfig.files ?? DEFAULT_CONFIG.files,
    ports,
    baseBranch: userConfig.baseBranch,
    env: {
      unique: {
        ...DEFAULT_CONFIG.env.unique,
        ...userConfig.env?.unique,
      },
    },
    postCreate: userConfig.postCreate ?? DEFAULT_CONFIG.postCreate,
    preRemove: userConfig.preRemove ?? DEFAULT_CONFIG.preRemove,
  };
}
