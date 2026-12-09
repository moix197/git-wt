import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createMockGitRepo, type MockGitRepo } from "../helpers/mock-git.js";
import { createTempDir, createFileStructure, type TempDirContext } from "../helpers/mock-fs.js";
import { findAdminDir, getDirtyEntries, inspectWorktree, unregisterWorktree } from "../../src/core/worktree.js";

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

describe("inspectWorktree / unregisterWorktree (real git)", () => {
  let repo: MockGitRepo;
  let common: string;
  const wt = (n: string) => path.join(repo.root, "..", `${path.basename(repo.root)}--${n}`);
  beforeEach(() => {
    repo = createMockGitRepo("inspect-");
    common = path.join(repo.repoRoot, ".git");
  });
  afterEach(() => {
    for (const n of ["a", "b"]) fs.rmSync(wt(n), { recursive: true, force: true });
    repo.cleanup();
  });

  it("ok for a registered worktree; no-git for a subdirectory git would resolve to a parent", () => {
    repo.git("worktree", "add", "-q", wt("a"), "-b", "a");
    const id = inspectWorktree(wt("a"), common);
    expect(id.kind).toBe("ok");
    expect(id.adminDir && path.dirname(id.adminDir)).toBe(path.join(common, "worktrees"));
    fs.mkdirSync(path.join(repo.repoRoot, "sub"));
    expect(inspectWorktree(path.join(repo.repoRoot, "sub"), common).kind).toBe("no-git");
    expect(inspectWorktree(path.join(repo.repoRoot, "nope"), common).kind).toBe("missing");
  });

  it("a .git file pointing at this entry's admin dir that git cannot use is 'no-git'; any other .git is 'foreign'", () => {
    repo.git("worktree", "add", "-q", wt("a"), "-b", "a");
    const admin = findAdminDir(common, wt("a"))!;
    fs.rmSync(path.join(admin, "HEAD")); // git can no longer use it
    expect(inspectWorktree(wt("a"), common).kind).toBe("no-git");
    fs.rmSync(path.join(wt("a"), ".git")); // hidden on Windows: cannot be overwritten in place
    fs.writeFileSync(path.join(wt("a"), ".git"), `gitdir: ${path.join(repo.root, "elsewhere")}\n`);
    expect(inspectWorktree(wt("a"), common).kind).toBe("foreign");
  });

  it("unregister deletes only the admin dir matched to this path; other stale entries stay", () => {
    repo.git("worktree", "add", "-q", wt("a"), "-b", "a");
    repo.git("worktree", "add", "-q", wt("b"), "-b", "b");
    const adminA = findAdminDir(common, wt("a"))!;
    const adminB = findAdminDir(common, wt("b"))!;
    fs.rmSync(wt("a"), { recursive: true, force: true });
    fs.rmSync(wt("b"), { recursive: true, force: true });
    // a mismatched admin dir is refused and nothing is deleted
    expect(() => unregisterWorktree(wt("a"), adminB, common)).toThrow(/not deleting/);
    expect(fs.existsSync(adminB)).toBe(true);
    expect(() => unregisterWorktree(wt("a"), adminA, common)).not.toThrow();
    expect(fs.existsSync(adminA)).toBe(false);
    expect(fs.existsSync(adminB)).toBe(true);
    expect(repo.git("worktree", "list", "--porcelain")).toContain("--b");
  });

  it("findAdminDir tolerates CRLF, backslashes, trailing separators and case in the gitdir file", () => {
    repo.git("worktree", "add", "-q", wt("a"), "-b", "a");
    const admin = findAdminDir(common, wt("a"))!;
    const gitdir = path.join(admin, "gitdir");
    const dotGit = path.join(wt("a"), ".git");
    for (const content of [
      `${dotGit.replace(/\\/g, "/")}\r\n`,
      `${dotGit.replace(/\//g, "\\")}\\\n`,
      `${process.platform === "win32" ? dotGit.toUpperCase() : dotGit}/\n`,
    ]) {
      fs.writeFileSync(gitdir, content);
      expect(findAdminDir(common, wt("a")), JSON.stringify(content)).toBe(admin);
      expect(findAdminDir(common, `${wt("a")}${path.sep}`)).toBe(admin);
    }
  });

  it("findAdminDir does not follow links: a path reaching a's directory through a junction is not a's entry", () => {
    repo.git("worktree", "add", "-q", wt("a"), "-b", "a");
    const parent = path.dirname(wt("a"));
    const alias = path.join(repo.root, "alias");
    fs.symlinkSync(parent, alias, "junction");
    try {
      expect(findAdminDir(common, path.join(alias, path.basename(wt("a"))))).toBeUndefined();
      expect(findAdminDir(common, wt("a"))).toBeDefined();
    } finally {
      fs.unlinkSync(alias);
    }
  });

  it("unregister refuses an admin dir outside <common>/worktrees and a worktree dir that still exists", () => {
    const outside = path.join(repo.root, "not-admin");
    fs.mkdirSync(outside);
    expect(() => unregisterWorktree(wt("gone"), outside, common)).toThrow(/not deleting/);
    expect(fs.existsSync(outside)).toBe(true);
    repo.git("worktree", "add", "-q", wt("a"), "-b", "a");
    expect(() => unregisterWorktree(wt("a"), undefined, common)).toThrow(/still exists/);
    expect(fs.existsSync(path.join(wt("a"), ".git"))).toBe(true);
  });
});
