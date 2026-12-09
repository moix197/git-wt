import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createMockGitRepo, type MockGitRepo } from "../helpers/mock-git.js";
import { createFileStructure } from "../helpers/mock-fs.js";

// Pass-through exec that can be told to fail one kind of git call.
const failing = vi.hoisted(() => ({ match: null as null | ((args: string[]) => boolean) }));
vi.mock("../../src/platform/shell.js", async (orig) => {
  const real = await orig<typeof import("../../src/platform/shell.js")>();
  return {
    ...real,
    exec: (cmd: string, args: string[], opts?: Parameters<typeof real.exec>[2]) => {
      if (cmd === "git" && failing.match?.(args)) throw new Error("fatal: forced git failure");
      return real.exec(cmd, args, opts);
    },
  };
});

import { applyFileRules } from "../../src/core/files.js";

describe("symlink rule: exclude line not confirmed -> link removed (fail closed)", () => {
  let repo: MockGitRepo;
  let wt: string;
  const excludePath = () => path.join(repo.repoRoot, ".git/info/exclude");
  const readExclude = () => (fs.existsSync(excludePath()) ? fs.readFileSync(excludePath(), "utf-8") : "");

  beforeEach(() => {
    repo = createMockGitRepo("files-exclude-fail-");
    wt = path.join(repo.root, "..", path.basename(repo.root) + "--wt");
  });
  afterEach(() => {
    failing.match = null;
    vi.restoreAllMocks();
    try { repo.git("worktree", "remove", "--force", wt); } catch { /* ignore */ }
    fs.rmSync(wt, { recursive: true, force: true });
    repo.cleanup();
  });

  it("removes the link when git cannot locate info/exclude, even though the branch's .gitignore ignores it", () => {
    // The current branch ignores data/, so check-ignore in the worktree alone would pass.
    createFileStructure(repo.repoRoot, { ".gitignore": "data/\n" });
    repo.git("add", ".gitignore");
    repo.git("commit", "-m", "ignore data");
    createFileStructure(repo.repoRoot, { "data/d.txt": "d" });
    repo.git("worktree", "add", wt, "-b", "feat");
    const before = readExclude();

    failing.match = (args) => args.includes("--git-path");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => applyFileRules([{ pattern: "data", strategy: "symlink" }], repo.repoRoot, wt)).not.toThrow();
    const warned = warn.mock.calls.join("\n");

    expect(warned).toMatch(/'data' \(symlink\): could not make the link ignored in the worktree \(git could not locate info\/exclude/);
    expect(fs.existsSync(path.join(wt, "data"))).toBe(false);
    expect(fs.readFileSync(path.join(repo.repoRoot, "data/d.txt"), "utf-8")).toBe("d");
    expect(fs.readdirSync(path.join(repo.repoRoot, "data"))).toEqual(["d.txt"]);
    expect(readExclude()).toBe(before);
  });
});
