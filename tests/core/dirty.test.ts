import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createMockGitRepo, type MockGitRepo } from "../helpers/mock-git.js";
import { createTempDir, createFileStructure, type TempDirContext } from "../helpers/mock-fs.js";
import { getDirtyEntries, verifyWorktreeRoot } from "../../src/core/worktree.js";

const linkType = process.platform === "win32" ? "junction" : "dir";

describe("getDirtyEntries (real git)", () => {
  let repo: MockGitRepo;
  let outside: TempDirContext;

  beforeEach(() => {
    repo = createMockGitRepo("dirty-");
    outside = createTempDir("dirty-target-");
    createFileStructure(outside.root, { "f.txt": "target", "deep/g.txt": "g" });
  });
  afterEach(() => {
    repo.cleanup();
    outside.cleanup();
  });

  it("is empty for a clean tree", () => {
    expect(getDirtyEntries(repo.repoRoot)).toEqual([]);
  });

  it("ignores content under a link at ANY depth (not just the last component)", () => {
    fs.mkdirSync(path.join(repo.repoRoot, "a"));
    fs.writeFileSync(path.join(repo.repoRoot, "a", "real.txt"), "mine");
    fs.symlinkSync(outside.root, path.join(repo.repoRoot, "a", "link"), linkType);
    fs.symlinkSync(outside.root, path.join(repo.repoRoot, "top"), linkType);
    const entries = getDirtyEntries(repo.repoRoot);
    expect(entries.join("\n")).toContain("a/real.txt");
    expect(entries.join("\n")).not.toMatch(/a\/link|top/);
  });

  it("reports renames, deletions, and names that porcelain would quote", () => {
    createFileStructure(repo.repoRoot, { "old.txt": "o", "gone.txt": "g" });
    repo.git("add", ".");
    repo.git("commit", "-m", "files");
    repo.git("mv", "old.txt", "new name.txt");
    fs.rmSync(path.join(repo.repoRoot, "gone.txt"));
    fs.writeFileSync(path.join(repo.repoRoot, "ñandú café.txt"), "u");
    const entries = getDirtyEntries(repo.repoRoot);
    const all = entries.join("\n");
    expect(all).toContain("old.txt -> new name.txt");
    expect(all).toContain("gone.txt");
    expect(all).toContain("ñandú café.txt");
    expect(entries).toHaveLength(3);
  });
});

describe("verifyWorktreeRoot (real git)", () => {
  let repo: MockGitRepo;
  beforeEach(() => {
    repo = createMockGitRepo("verify-");
  });
  afterEach(() => repo.cleanup());

  it("accepts the repo root and rejects a subdirectory that git resolves to a parent", () => {
    expect(verifyWorktreeRoot(repo.repoRoot)).toBeNull();
    fs.mkdirSync(path.join(repo.repoRoot, "sub"));
    expect(verifyWorktreeRoot(path.join(repo.repoRoot, "sub"))).toMatch(/\.git/);
  });
});
