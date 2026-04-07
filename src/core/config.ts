import fs from "node:fs";
import path from "node:path";
import { exec } from "../platform/shell.js";
import { CONFIG_FILENAME, DEFAULT_CONFIG } from "../constants.js";
import type { GitWtConfig } from "../types.js";

export function getRepoRoot(): string {
  return exec("git", ["rev-parse", "--show-toplevel"]);
}

export function loadConfig(repoRoot?: string): GitWtConfig {
  const root = repoRoot ?? getRepoRoot();
  const configPath = path.join(root, CONFIG_FILENAME);

  if (!fs.existsSync(configPath)) {
    return { ...DEFAULT_CONFIG };
  }

  const raw = fs.readFileSync(configPath, "utf-8");
  const userConfig = JSON.parse(raw) as Partial<GitWtConfig>;

  return {
    worktreeDir: userConfig.worktreeDir ?? DEFAULT_CONFIG.worktreeDir,
    files: userConfig.files ?? DEFAULT_CONFIG.files,
    ports: {
      ...DEFAULT_CONFIG.ports,
      ...userConfig.ports,
    },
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
