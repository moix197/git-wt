import type { GitWtConfig } from "./types.js";

export const META_FILENAME = "git-wt-meta.json";
export const PORTS_FILENAME = "git-wt-ports.json";
export const CONFIG_FILENAME = ".git-wt.json";

export const DEFAULT_CONFIG: GitWtConfig = {
  worktreeDir: "../{repo}--{branch}",
  files: [
    { pattern: ".env", strategy: "copy" },
    { pattern: ".env.*", strategy: "copy" },
    { pattern: "apps/*/.env*", strategy: "copy" },
    { pattern: ".vscode", strategy: "symlink" },
    { pattern: "CLAUDE.md", strategy: "symlink" },
    { pattern: ".claude", strategy: "symlink" },
  ],
  ports: {
    enabled: true,
    basePort: 3000,
    increment: 100,
    envVars: ["PORT", "WS_PORT"],
    urlEnvVars: [],
  },
  env: {
    unique: {},
  },
  postCreate: ["{pm} install"],
  preRemove: [],
};
