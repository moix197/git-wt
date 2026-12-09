export type FileStrategy = "copy" | "symlink";

export interface FileRule {
  pattern: string;
  strategy: FileStrategy;
}

export interface PortsConfig {
  enabled: boolean;
  basePort: number;
  increment: number;
  envVars: string[];
  /** Env vars whose value embeds a port as `:<port>` inside a URL (e.g. REALTIME_URL). */
  urlEnvVars?: string[];
}

export interface EnvConfig {
  /**
   * Per-worktree unique env vars. Templates support {repo} and {branch}.
   * Each entry is written to .env files in the worktree (replacing existing
   * lines or appending). Useful for things like COMPOSE_PROJECT_NAME.
   */
  unique: Record<string, string>;
}

export interface HookContext {
  packageManager: PackageManager;
  repo: string;
  branch: string;
}

export interface GitWtConfig {
  worktreeDir: string;
  /** Fallback base branch for `remove` safety checks when none was recorded at create time. */
  baseBranch?: string;
  files: FileRule[];
  ports: PortsConfig;
  env: EnvConfig;
  postCreate: string[];
  preRemove: string[];
}

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";
export type MonorepoTool = "turbo" | "nx" | null;

export interface DetectedEnvironment {
  packageManager: PackageManager;
  monorepoTool: MonorepoTool;
  repoRoot: string;
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  head: string;
  bare: boolean;
  /** Set when `git worktree lock` was used; the value is the reason ("" if none). */
  locked?: string;
}

export interface WorktreeMeta {
  branch: string;
  from: string;
  location: "local" | "remote";
  path: string;
  createdAt: string;
}

export interface WorktreeMetaStore {
  worktrees: Record<string, WorktreeMeta>;
}

export interface PortAllocation {
  branch: string;
  offset: number;
}

export interface PortStore {
  allocations: Record<string, PortAllocation>;
  nextOffset: number;
}
