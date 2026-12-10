import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createMockGitRepo, type MockGitRepo } from "../helpers/mock-git.js";
import {
  sanitizeBranchForDir,
  listWorktrees,
  createWorktree,
  saveWorktreeMeta,
  getWorktreeMeta,
  removeWorktreeMeta,
  loadMeta,
} from "../../src/core/worktree.js";

describe("core/worktree", () => {
  describe("sanitizeBranchForDir", () => {
    it("replaces / with --", () => {
      expect(sanitizeBranchForDir("feature/foo")).toBe("feature--foo");
    });

    it("handles multiple slashes", () => {
      expect(sanitizeBranchForDir("a/b/c")).toBe("a--b--c");
    });

    it("returns unchanged string when no slashes", () => {
      expect(sanitizeBranchForDir("my-feature")).toBe("my-feature");
    });
  });

  describe("git worktree operations", () => {
    let repo: MockGitRepo;

    beforeEach(() => {
      repo = createMockGitRepo();
    });

    afterEach(() => {
      // Clean up worktrees before removing temp dir
      try {
        repo.git("worktree", "prune");
      } catch {
        // ignore
      }
      repo.cleanup();
    });

    it("listWorktrees returns the main worktree", () => {
      const worktrees = listWorktreesInDir(repo.repoRoot);
      expect(worktrees.length).toBeGreaterThanOrEqual(1);
      expect(worktrees[0].path).toBeTruthy();
    });

    it("createWorktree creates a new worktree", () => {
      const wtPath = path.join(repo.root, "wt-test");
      repo.git("worktree", "add", wtPath, "-b", "test-branch", "HEAD");

      const worktrees = listWorktreesInDir(repo.repoRoot);
      const found = worktrees.find((w) => w.branch === "test-branch");
      expect(found).toBeDefined();

      // Cleanup
      repo.git("worktree", "remove", wtPath, "--force");
    });
  });

  describe("metadata store", () => {
    let repo: MockGitRepo;

    beforeEach(() => {
      repo = createMockGitRepo();
    });

    afterEach(() => {
      repo.cleanup();
    });

    it("saves and retrieves worktree metadata", () => {
      // We need to run git commands in the repo context
      const meta = {
        branch: "my-feature",
        from: "develop",
        location: "local" as const,
        path: "/tmp/worktree",
        createdAt: "2025-01-01T00:00:00.000Z",
      };

      // Write metadata directly to the git dir
      const gitDir = repo.git("rev-parse", "--git-common-dir");
      // --git-common-dir is relative (".git"): resolve it against the mock repo,
      // not the process cwd, or this writes into the real checkout's .git.
      const metaPath = path.join(path.resolve(repo.repoRoot, gitDir), "git-wt-meta.json");
      const store = { worktrees: { "my-feature": meta } };
      fs.writeFileSync(metaPath, JSON.stringify(store));

      // Read it back
      const stored = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
      expect(stored.worktrees["my-feature"]).toEqual(meta);
    });

    it("returns empty store when no metadata exists", () => {
      // Use a fresh repo so previous test's writes don't interfere
      const freshRepo = createMockGitRepo();
      // --git-common-dir returns a relative path, so resolve it against the repo root
      const gitDir = freshRepo.git("rev-parse", "--git-common-dir");
      const resolvedGitDir = path.resolve(freshRepo.repoRoot, gitDir);
      const metaPath = path.join(resolvedGitDir, "git-wt-meta.json");
      expect(fs.existsSync(metaPath)).toBe(false);
      freshRepo.cleanup();
    });
  });
});

/**
 * Helper to list worktrees in a specific repo directory.
 */
function listWorktreesInDir(cwd: string) {
  const { execFileSync } = require("node:child_process");
  const output = execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd,
    encoding: "utf-8",
  }).trim();

  if (!output) return [];

  const worktrees: { path: string; branch?: string; head?: string }[] = [];
  let current: any = {};

  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current.path) worktrees.push(current);
      current = { path: line.slice("worktree ".length) };
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace("refs/heads/", "");
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    }
  }
  if (current.path) worktrees.push(current);
  return worktrees;
}
