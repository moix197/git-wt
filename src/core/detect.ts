import fs from "node:fs";
import path from "node:path";
import type { DetectedEnvironment, PackageManager, MonorepoTool } from "../types.js";
import { getRepoRoot } from "./config.js";

export function detectPackageManager(repoRoot: string): PackageManager {
  // Check lockfiles first
  if (fs.existsSync(path.join(repoRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(repoRoot, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(repoRoot, "bun.lockb")) || fs.existsSync(path.join(repoRoot, "bun.lock"))) return "bun";
  if (fs.existsSync(path.join(repoRoot, "package-lock.json"))) return "npm";

  // Check packageManager field in package.json
  const pkgPath = path.join(repoRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
      if (typeof pkg.packageManager === "string") {
        const name = pkg.packageManager.split("@")[0];
        if (name === "pnpm" || name === "yarn" || name === "bun") return name;
      }
    } catch {
      // ignore parse errors
    }
  }

  return "npm";
}

export function detectMonorepoTool(repoRoot: string): MonorepoTool {
  if (fs.existsSync(path.join(repoRoot, "turbo.json"))) return "turbo";
  if (fs.existsSync(path.join(repoRoot, "nx.json"))) return "nx";
  return null;
}

export function detectEnvironment(repoRoot?: string): DetectedEnvironment {
  const root = repoRoot ?? getRepoRoot();
  return {
    packageManager: detectPackageManager(root),
    monorepoTool: detectMonorepoTool(root),
    repoRoot: root,
  };
}
