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
}

export interface GitWtConfig {
  worktreeDir: string;
  files: FileRule[];
  ports: PortsConfig;
  postCreate: string[];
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
