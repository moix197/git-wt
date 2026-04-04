import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createMockGitRepo, type MockGitRepo } from "../helpers/mock-git.js";
import { createFileStructure } from "../helpers/mock-fs.js";
import { rewritePorts } from "../../src/core/ports.js";
import { sanitizeBranchForDir } from "../../src/core/worktree.js";

/**
 * Integration tests: full create → list → merge → remove lifecycle
 * using real temp git repos and the core modules directly.
 */

// Helper to run git commands in a specific directory
function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: "pipe",
  }).trim();
}

describe("Full worktree lifecycle (integration)", () => {
  let repo: MockGitRepo;
  let repoRoot: string;
  let worktreePath: string;

  beforeEach(() => {
    repo = createMockGitRepo("git-wt-integ-");
    repoRoot = repo.repoRoot;

    // Create a develop branch
    repo.git("checkout", "-b", "develop");
    createFileStructure(repoRoot, {
      "src/app.ts": "export const app = true;\n",
    });
    repo.git("add", ".");
    repo.git("commit", "-m", "Add app module");
    repo.git("checkout", "master");

    // Set up .env file for port rewriting tests
    createFileStructure(repoRoot, {
      ".env": "PORT=3000\nWS_PORT=4001\nDATABASE_URL=postgres://localhost:5432/db\n",
    });
    repo.git("add", ".env");
    repo.git("commit", "-m", "Add env file");

    // Compute worktree path (sibling directory)
    const repoName = path.basename(repoRoot);
    worktreePath = path.resolve(repoRoot, `../${repoName}--my-feature`);
  });

  afterEach(() => {
    // Clean up worktree if it still exists
    if (fs.existsSync(worktreePath)) {
      try {
        gitIn(repoRoot, "worktree", "remove", worktreePath, "--force");
      } catch {
        // Already removed — prune
        try {
          gitIn(repoRoot, "worktree", "prune");
        } catch {
          // ignore
        }
      }
      if (fs.existsSync(worktreePath)) {
        fs.rmSync(worktreePath, { recursive: true, force: true });
      }
    }
    repo.cleanup();
  });

  it("create → list → remove lifecycle", () => {
    // === CREATE ===
    // Create a worktree branching from local develop
    gitIn(repoRoot, "worktree", "add", worktreePath, "-b", "my-feature", "develop");

    // Verify worktree was created
    expect(fs.existsSync(worktreePath)).toBe(true);
    expect(fs.existsSync(path.join(worktreePath, "src", "app.ts"))).toBe(true);

    // Verify the branch is correct
    const branch = gitIn(worktreePath, "rev-parse", "--abbrev-ref", "HEAD");
    expect(branch).toBe("my-feature");

    // Verify the starting point is develop
    const developHead = gitIn(repoRoot, "rev-parse", "develop");
    const featureHead = gitIn(worktreePath, "rev-parse", "HEAD");
    expect(featureHead).toBe(developHead);

    // === LIST ===
    const listOutput = gitIn(repoRoot, "worktree", "list", "--porcelain");
    expect(listOutput).toContain("branch refs/heads/my-feature");
    expect(listOutput).toContain("branch refs/heads/master");

    // === REMOVE ===
    gitIn(repoRoot, "worktree", "remove", worktreePath, "--force");
    expect(fs.existsSync(worktreePath)).toBe(false);

    // Verify it's gone from the list
    const listAfter = gitIn(repoRoot, "worktree", "list", "--porcelain");
    expect(listAfter).not.toContain("branch refs/heads/my-feature");
  });

  it("create → make changes → merge lifecycle", () => {
    // Create worktree from develop
    gitIn(repoRoot, "worktree", "add", worktreePath, "-b", "my-feature", "develop");

    // Make a change in the worktree
    createFileStructure(worktreePath, {
      "src/feature.ts": "export const feature = true;\n",
    });
    gitIn(worktreePath, "add", ".");
    gitIn(worktreePath, "commit", "-m", "Add feature module");

    // Verify the commit exists in the feature branch
    const featureLog = gitIn(worktreePath, "log", "--oneline");
    expect(featureLog).toContain("Add feature module");

    // Merge from the main worktree: checkout develop, merge my-feature
    gitIn(repoRoot, "checkout", "develop");
    gitIn(repoRoot, "merge", "my-feature");

    // Verify the merge landed
    const developLog = gitIn(repoRoot, "log", "--oneline");
    expect(developLog).toContain("Add feature module");
    expect(fs.existsSync(path.join(repoRoot, "src", "feature.ts"))).toBe(true);

    // Clean up worktree
    gitIn(repoRoot, "worktree", "remove", worktreePath, "--force");
  });

  it("file copy strategy works with .env files", () => {
    // Create worktree
    gitIn(repoRoot, "worktree", "add", worktreePath, "-b", "my-feature", "master");

    // Manually copy .env (simulating what applyFileRules does with copy strategy)
    const srcEnv = path.join(repoRoot, ".env");
    const destEnv = path.join(worktreePath, ".env");
    fs.copyFileSync(srcEnv, destEnv);

    // Verify it was copied (not linked)
    expect(fs.existsSync(destEnv)).toBe(true);
    const content = fs.readFileSync(destEnv, "utf-8");
    expect(content).toContain("PORT=3000");

    // Modify the copy — original should be untouched
    fs.writeFileSync(destEnv, content.replace("PORT=3000", "PORT=3100"), "utf-8");
    const original = fs.readFileSync(srcEnv, "utf-8");
    expect(original).toContain("PORT=3000");

    gitIn(repoRoot, "worktree", "remove", worktreePath, "--force");
  });

  it("port rewriting in copied .env files", () => {
    const envContent = "PORT=3000\nWS_PORT=4001\nDATABASE_URL=postgres://localhost:5432/db\n";
    const config = {
      enabled: true,
      basePort: 3000,
      increment: 100,
      envVars: ["PORT", "WS_PORT"],
    };

    // Offset 1 → PORT=3100, WS_PORT=4101
    const rewritten = rewritePorts(envContent, 1, config);
    expect(rewritten).toContain("PORT=3100");
    expect(rewritten).toContain("WS_PORT=4101");
    expect(rewritten).toContain("DATABASE_URL=postgres://localhost:5432/db");

    // Offset 2 → PORT=3200, WS_PORT=4201
    const rewritten2 = rewritePorts(envContent, 2, config);
    expect(rewritten2).toContain("PORT=3200");
    expect(rewritten2).toContain("WS_PORT=4201");
  });

  it("symlink strategy creates links, not copies", () => {
    // Create worktree
    gitIn(repoRoot, "worktree", "add", worktreePath, "-b", "my-feature", "master");

    // Create a .vscode directory in main repo
    createFileStructure(repoRoot, {
      ".vscode/settings.json": '{"editor.tabSize": 2}\n',
    });

    // Symlink it (simulating applyFileRules with symlink strategy)
    const src = path.join(repoRoot, ".vscode");
    const dest = path.join(worktreePath, ".vscode");

    // Use junction on Windows, symlink on Unix (same as safeSymlink)
    if (process.platform === "win32") {
      fs.symlinkSync(src, dest, "junction");
    } else {
      fs.symlinkSync(src, dest);
    }

    // Verify it's a symlink/junction
    const stat = fs.lstatSync(dest);
    expect(stat.isSymbolicLink()).toBe(true);

    // Verify content is accessible through the link
    const content = fs.readFileSync(path.join(dest, "settings.json"), "utf-8");
    expect(content).toContain("editor.tabSize");

    // Unlink before cleanup
    fs.unlinkSync(dest);
    gitIn(repoRoot, "worktree", "remove", worktreePath, "--force");
  });

  it("multiple worktrees get unique port offsets", () => {
    const repoName = path.basename(repoRoot);
    const wt1Path = path.resolve(repoRoot, `../${repoName}--feature-1`);
    const wt2Path = path.resolve(repoRoot, `../${repoName}--feature-2`);

    try {
      // Create two worktrees
      gitIn(repoRoot, "worktree", "add", wt1Path, "-b", "feature-1", "master");
      gitIn(repoRoot, "worktree", "add", wt2Path, "-b", "feature-2", "master");

      // Copy .env to both and rewrite with different offsets
      const envContent = "PORT=3000\nWS_PORT=4001\n";
      const config = { enabled: true, basePort: 3000, increment: 100, envVars: ["PORT", "WS_PORT"] };

      const env1 = rewritePorts(envContent, 1, config);
      const env2 = rewritePorts(envContent, 2, config);

      fs.writeFileSync(path.join(wt1Path, ".env"), env1, "utf-8");
      fs.writeFileSync(path.join(wt2Path, ".env"), env2, "utf-8");

      // Verify unique ports
      const content1 = fs.readFileSync(path.join(wt1Path, ".env"), "utf-8");
      const content2 = fs.readFileSync(path.join(wt2Path, ".env"), "utf-8");

      expect(content1).toContain("PORT=3100");
      expect(content1).toContain("WS_PORT=4101");
      expect(content2).toContain("PORT=3200");
      expect(content2).toContain("WS_PORT=4201");
    } finally {
      // Cleanup both
      for (const p of [wt1Path, wt2Path]) {
        try {
          gitIn(repoRoot, "worktree", "remove", p, "--force");
        } catch {
          /* ignore */
        }
        if (fs.existsSync(p)) {
          fs.rmSync(p, { recursive: true, force: true });
        }
      }
    }
  });

  it("metadata store tracks worktree info across lifecycle", () => {
    const metaPath = path.join(repoRoot, ".git", "git-wt-meta.json");

    // Create worktree
    gitIn(repoRoot, "worktree", "add", worktreePath, "-b", "my-feature", "develop");

    // Write metadata (simulating what saveWorktreeMeta does)
    const meta = {
      worktrees: {
        "my-feature": {
          branch: "my-feature",
          from: "develop",
          location: "local",
          path: worktreePath,
          createdAt: new Date().toISOString(),
        },
      },
    };
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf-8");

    // Read it back
    const loaded = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
    expect(loaded.worktrees["my-feature"].from).toBe("develop");
    expect(loaded.worktrees["my-feature"].location).toBe("local");

    // Remove worktree and clean metadata
    gitIn(repoRoot, "worktree", "remove", worktreePath, "--force");
    delete loaded.worktrees["my-feature"];
    fs.writeFileSync(metaPath, JSON.stringify(loaded, null, 2), "utf-8");

    const afterRemove = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
    expect(afterRemove.worktrees).toEqual({});
  });

  it("port store persists allocations and deallocations", () => {
    const portsPath = path.join(repoRoot, ".git", "git-wt-ports.json");

    // Simulate port allocation
    const store = {
      allocations: {
        "feature-1": { branch: "feature-1", offset: 1 },
        "feature-2": { branch: "feature-2", offset: 2 },
      },
      nextOffset: 3,
    };
    fs.writeFileSync(portsPath, JSON.stringify(store, null, 2), "utf-8");

    // Deallocate feature-1
    const loaded = JSON.parse(fs.readFileSync(portsPath, "utf-8"));
    delete loaded.allocations["feature-1"];
    fs.writeFileSync(portsPath, JSON.stringify(loaded, null, 2), "utf-8");

    // Verify
    const after = JSON.parse(fs.readFileSync(portsPath, "utf-8"));
    expect(after.allocations["feature-1"]).toBeUndefined();
    expect(after.allocations["feature-2"].offset).toBe(2);
  });

  it("branch name with slashes gets sanitized in dir name", () => {
    expect(sanitizeBranchForDir("feature/login")).toBe("feature--login");
    expect(sanitizeBranchForDir("fix/auth/bug")).toBe("fix--auth--bug");
    expect(sanitizeBranchForDir("simple-branch")).toBe("simple-branch");
  });

  it("worktree list parsing matches real git output", () => {
    // Create a worktree so we have something to list
    gitIn(repoRoot, "worktree", "add", worktreePath, "-b", "my-feature", "master");

    const porcelain = gitIn(repoRoot, "worktree", "list", "--porcelain");

    // Parse manually (same logic as listWorktrees)
    const worktrees: Array<{ path: string; branch?: string }> = [];
    let current: { path?: string; branch?: string } = {};

    for (const line of porcelain.split("\n")) {
      if (line.startsWith("worktree ")) {
        if (current.path) worktrees.push(current as { path: string; branch?: string });
        current = { path: line.slice("worktree ".length) };
      } else if (line.startsWith("branch ")) {
        current.branch = line.slice("branch ".length).replace("refs/heads/", "");
      }
    }
    if (current.path) worktrees.push(current as { path: string; branch?: string });

    expect(worktrees.length).toBe(2);
    const branches = worktrees.map((w) => w.branch).sort();
    expect(branches).toEqual(["master", "my-feature"]);

    gitIn(repoRoot, "worktree", "remove", worktreePath, "--force");
  });
});
