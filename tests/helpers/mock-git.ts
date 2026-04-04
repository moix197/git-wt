import { execFileSync } from "node:child_process";
import path from "node:path";
import { createTempDir, createFileStructure, type TempDirContext } from "./mock-fs.js";

export interface MockGitRepo extends TempDirContext {
  repoRoot: string;
  git: (...args: string[]) => string;
}

/**
 * Create a temporary git repository for integration tests.
 */
export function createMockGitRepo(prefix = "git-wt-repo-"): MockGitRepo {
  const ctx = createTempDir(prefix);
  const repoRoot = ctx.root;

  const git = (...args: string[]): string => {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf-8",
      stdio: "pipe",
    }).trim();
  };

  // Initialize repo
  git("init");
  git("config", "user.email", "test@test.com");
  git("config", "user.name", "Test User");

  // Create initial commit so we have a branch
  createFileStructure(repoRoot, {
    "README.md": "# Test repo\n",
  });
  git("add", ".");
  git("commit", "-m", "Initial commit");

  return {
    ...ctx,
    repoRoot,
    git,
  };
}
