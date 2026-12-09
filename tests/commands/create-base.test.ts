import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createMockGitRepo, type MockGitRepo } from "../helpers/mock-git.js";

// Simulate `git worktree add -b` whose retry hit "already exists": the first
// attempt created the branch, the retried command then failed.
vi.mock("../../src/core/worktree.js", async (orig) => {
  const real = await orig<typeof import("../../src/core/worktree.js")>();
  return {
    ...real,
    createWorktree: (_p: string, branch: string, startRef: string) => {
      execFileSync("git", ["branch", branch, startRef], { stdio: "pipe" });
      throw new Error(`fatal: a branch named '${branch}' already exists`);
    },
  };
});

describe("create records the base when the -b attempt was retried into the attach fallback", () => {
  let repo: MockGitRepo;
  let cwd: string;
  beforeEach(() => {
    repo = createMockGitRepo("create-base-");
    fs.writeFileSync(
      path.join(repo.repoRoot, ".git-wt.json"),
      JSON.stringify({ worktreeDir: "../{repo}--{branch}", files: [], ports: false, postCreate: [] }),
    );
    cwd = process.cwd();
    process.chdir(repo.repoRoot);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    process.chdir(cwd);
    vi.restoreAllMocks();
    fs.rmSync(path.join(repo.root, "..", `${path.basename(repo.root)}--feat`), { recursive: true, force: true });
    repo.cleanup();
  });

  it("branch created by this invocation (retry hit 'already exists'): base still recorded", async () => {
    const base = repo.git("rev-parse", "--abbrev-ref", "HEAD");
    const { createCommand } = await import("../../src/commands/create.js");
    await createCommand.parseAsync(["feat", "--from", base, "--local"], { from: "user" });
    expect(repo.git("config", "--get", "branch.feat.gitwt-base")).toBe(base);
  });
});
