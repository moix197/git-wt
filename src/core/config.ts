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

/**
 * Root of the MAIN checkout (not the current linked worktree): the parent of
 * the common git dir. Config and file-rule sources are resolved against it.
 */
export function getRepoRoot(cwd?: string): string {
  return path.dirname(getCommonDir(cwd));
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
