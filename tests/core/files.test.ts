import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createTempDir, createFileStructure, type TempDirContext } from "../helpers/mock-fs.js";
import { expandPattern, isPathSafe, applyFileRules } from "../../src/core/files.js";

describe("core/files", () => {
  let ctx: TempDirContext;

  beforeEach(() => {
    ctx = createTempDir("files-test-");
  });

  afterEach(() => {
    ctx.cleanup();
  });

  describe("expandPattern", () => {
    it("matches a literal file", () => {
      createFileStructure(ctx.root, { ".env": "PORT=3000" });
      const matches = expandPattern(".env", ctx.root);
      expect(matches).toEqual([path.join(ctx.root, ".env")]);
    });

    it("matches .env.* pattern", () => {
      createFileStructure(ctx.root, {
        ".env": "base",
        ".env.local": "local",
        ".env.docker": "docker",
      });
      const matches = expandPattern(".env.*", ctx.root);
      expect(matches.length).toBe(2);
      expect(matches.map((m) => path.basename(m)).sort()).toEqual([
        ".env.docker",
        ".env.local",
      ]);
    });

    it("matches nested wildcard pattern apps/*/.env*", () => {
      createFileStructure(ctx.root, {
        "apps/web/.env": "PORT=3000",
        "apps/web/.env.local": "SECRET=abc",
        "apps/api/.env": "PORT=4000",
        "apps/api/src/index.ts": "// not matched",
      });
      const matches = expandPattern("apps/*/.env*", ctx.root);
      expect(matches.length).toBe(3);
    });

    it("returns empty array for non-existent pattern", () => {
      const matches = expandPattern("nonexistent", ctx.root);
      expect(matches).toEqual([]);
    });
  });

  describe("isPathSafe", () => {
    it("accepts paths within repo root", () => {
      expect(isPathSafe(path.join(ctx.root, "src", "file.ts"), ctx.root)).toBe(true);
    });

    it("accepts the repo root itself", () => {
      expect(isPathSafe(ctx.root, ctx.root)).toBe(true);
    });

    it("rejects paths that escape the repo root", () => {
      expect(isPathSafe(path.join(ctx.root, "..", "etc", "passwd"), ctx.root)).toBe(false);
    });

    it("rejects paths using .. traversal", () => {
      const escaped = path.resolve(ctx.root, "apps", "..", "..", "secret");
      expect(isPathSafe(escaped, ctx.root)).toBe(false);
    });
  });

  describe("applyFileRules", () => {
    it("copies files with copy strategy", () => {
      createFileStructure(ctx.root, { ".env": "PORT=3000\nDB=postgres" });
      const dest = path.join(ctx.root, "worktree");
      fs.mkdirSync(dest);

      applyFileRules(
        [{ pattern: ".env", strategy: "copy" }],
        ctx.root,
        dest,
      );

      expect(fs.readFileSync(path.join(dest, ".env"), "utf-8")).toBe(
        "PORT=3000\nDB=postgres",
      );
    });

    it("creates symlinks with symlink strategy", () => {
      const vscodeDir = path.join(ctx.root, ".vscode");
      fs.mkdirSync(vscodeDir);
      fs.writeFileSync(path.join(vscodeDir, "settings.json"), "{}");

      const dest = path.join(ctx.root, "worktree");
      fs.mkdirSync(dest);

      applyFileRules(
        [{ pattern: ".vscode", strategy: "symlink" }],
        ctx.root,
        dest,
      );

      const linkPath = path.join(dest, ".vscode");
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    });

    it("creates parent directories when needed", () => {
      createFileStructure(ctx.root, {
        "apps/web/.env": "PORT=3000",
      });
      const dest = path.join(ctx.root, "worktree");
      fs.mkdirSync(dest);

      applyFileRules(
        [{ pattern: "apps/web/.env", strategy: "copy" }],
        ctx.root,
        dest,
      );

      expect(fs.existsSync(path.join(dest, "apps", "web", ".env"))).toBe(true);
    });
  });
});

import { execFileSync } from "node:child_process";
import { ensureLinkIgnored } from "../../src/core/files.js";
import { createMockGitRepo } from "../helpers/mock-git.js";

describe("core/files directory symlink rules (real git)", () => {
  it("links a nested gitignored dir, creating parents; status stays clean; exclude fallback is idempotent", () => {
    const repo = createMockGitRepo("files-link-");
    const wt = path.join(repo.root, "..", path.basename(repo.root) + "--wt");
    try {
      createFileStructure(repo.repoRoot, { ".gitignore": ".suite/verified/\ndata/\n" });
      repo.git("add", ".");
      repo.git("commit", "-m", "ignore");
      createFileStructure(repo.repoRoot, {
        ".suite/verified/v.txt": "v",
        "data/d.txt": "d",
        "shared/s.txt": "not-ignored",
      });
      repo.git("worktree", "add", wt, "-b", "feat");
      applyFileRules(
        [
          { pattern: ".suite/verified", strategy: "symlink" },
          { pattern: "data", strategy: "symlink" },
          { pattern: "shared", strategy: "symlink" },
        ],
        repo.repoRoot,
        wt,
      );
      for (const rel of [".suite/verified", "data", "shared"]) {
        expect(fs.lstatSync(path.join(wt, rel)).isSymbolicLink()).toBe(true);
      }
      expect(fs.readFileSync(path.join(wt, "data/d.txt"), "utf-8")).toBe("d");
      const status = execFileSync("git", ["-C", wt, "status", "--porcelain"], { encoding: "utf-8" });
      expect(status.trim()).toBe("");

      // `shared` was NOT gitignored, so the exclude fallback must have fired exactly once
      const exclude = fs.readFileSync(path.join(repo.repoRoot, ".git/info/exclude"), "utf-8");
      expect(exclude.split("\n").filter((l) => l === "/shared")).toHaveLength(1);
      expect(exclude).not.toContain("/data");
      expect(ensureLinkIgnored(wt, "shared")).toBe(false); // idempotent
      const again = fs.readFileSync(path.join(repo.repoRoot, ".git/info/exclude"), "utf-8");
      expect(again).toBe(exclude);
    } finally {
      try { repo.git("worktree", "remove", "--force", wt); } catch { /* ignore */ }
      fs.rmSync(wt, { recursive: true, force: true });
      repo.cleanup();
    }
  });
});
