import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync, execFileSync } from "node:child_process";
import { createMockGitRepo, type MockGitRepo } from "../helpers/mock-git.js";
import { createFileStructure } from "../helpers/mock-fs.js";

/**
 * End-to-end CLI tests against the built dist/index.cjs, with stdin NOT a TTY
 * (spawnSync with stdin "ignore"), real git and real junctions.
 */
const CLI = path.resolve(__dirname, "../../dist/index.cjs");
const sha = (f: string) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");

function run(cwd: string, ...args: string[]) {
  const r = spawnSync("node", [CLI, ...args], { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

describe("git-wt CLI (non-interactive, real fs/git)", () => {
  let repo: MockGitRepo;
  let main: string;
  let wt: string;
  let base: string;
  let dataHash: string;
  const extra: string[] = [];

  beforeAll(() => {
    execFileSync("npx", ["tsup"], { cwd: path.resolve(__dirname, "../.."), stdio: "pipe", shell: true });
  }, 120_000);

  beforeEach(() => {
    repo = createMockGitRepo("git-wt-cli-");
    main = repo.repoRoot;
    base = repo.git("rev-parse", "--abbrev-ref", "HEAD");
    createFileStructure(main, {
      "CLAUDE.md": "tracked\n",
      ".gitignore": ".env\ndata/\n.suite/verified/\nnode_modules/\n",
      ".git-wt.json": JSON.stringify({
        worktreeDir: "../{repo}--{branch}",
        files: [
          { pattern: ".env", strategy: "copy" },
          { pattern: "data", strategy: "symlink" },
          { pattern: ".suite/verified", strategy: "symlink" },
        ],
        ports: false,
        postCreate: [],
      }),
      ".env": "SECRET=1\nPORT=3000\n",
      "data/file.txt": "important",
      ".suite/verified/v.txt": "v",
    });
    repo.git("add", ".");
    repo.git("commit", "-m", "setup");
    dataHash = sha(path.join(main, "data/file.txt"));
    wt = path.resolve(main, `../${path.basename(main)}--feat`);
    extra.length = 0;
  });

  afterEach(() => {
    try { repo.git("worktree", "prune"); } catch { /* ignore */ }
    for (const p of [wt, ...extra]) fs.rmSync(p, { recursive: true, force: true });
    repo.cleanup();
  });

  const create = (cwd = main, name = "feat") =>
    run(cwd, "create", name, "--from", base, "--local");
  const gitWt = (...a: string[]) => execFileSync("git", ["-C", wt, ...a], { encoding: "utf-8" }).trim();

  it("create: copies .env, junctions data, keeps status clean, no CLAUDE.md symlink, ports untouched", () => {
    const r = create();
    expect(r.code, r.out).toBe(0);
    expect(fs.readFileSync(path.join(wt, ".env"), "utf-8")).toBe("SECRET=1\nPORT=3000\n");
    expect(fs.lstatSync(path.join(wt, ".env")).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(path.join(wt, "data")).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(wt, ".suite/verified")).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(wt, "CLAUDE.md")).isSymbolicLink()).toBe(false);
    expect(gitWt("status", "--porcelain")).toBe("");
    // base recorded
    expect(repo.git("config", "branch.feat.gitwt-base")).toBe(base);
  });

  it("list works from main, the worktree root and a worktree subdirectory", () => {
    create();
    fs.mkdirSync(path.join(wt, "sub/dir"), { recursive: true });
    for (const cwd of [main, wt, path.join(wt, "sub/dir")]) {
      const r = run(cwd, "list");
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain("feat");
    }
  });

  it("create works from inside a worktree and resolves config/sources/worktreeDir against the main checkout", () => {
    create();
    fs.mkdirSync(path.join(wt, "sub"), { recursive: true });
    const second = path.resolve(main, `../${path.basename(main)}--second`);
    extra.push(second);
    const r = create(path.join(wt, "sub"), "second");
    expect(r.code, r.out).toBe(0);
    expect(fs.existsSync(path.join(second, ".env"))).toBe(true);
    expect(fs.realpathSync(path.join(second, "data/file.txt"))).toBe(fs.realpathSync(path.join(main, "data/file.txt")));
    run(main, "remove", "second", "--yes");
  });

  it("remove refuses untracked/dirty worktree even with --yes; --force overrides", () => {
    create();
    fs.writeFileSync(path.join(wt, "scratch.txt"), "untracked");
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/uncommitted/);
    expect(r.out).toMatch(/--force/);
    expect(fs.existsSync(wt)).toBe(true);
    const f = run(main, "remove", "feat", "--force");
    expect(f.code, f.out).toBe(0);
    expect(fs.existsSync(wt)).toBe(false);
    expect(sha(path.join(main, "data/file.txt"))).toBe(dataHash);
  });

  it("remove refuses modified tracked files", () => {
    create();
    fs.writeFileSync(path.join(wt, "README.md"), "changed\n");
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code).not.toBe(0);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it("remove refuses an unmerged branch; succeeds once merged; data target intact", () => {
    create();
    fs.writeFileSync(path.join(wt, "new.txt"), "x");
    gitWt("add", "new.txt");
    gitWt("commit", "-m", "work");
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/not merged/);
    expect(fs.existsSync(wt)).toBe(true);

    repo.git("merge", "--ff-only", "feat");
    const ok = run(main, "remove", "feat", "--yes");
    expect(ok.code, ok.out).toBe(0);
    expect(fs.existsSync(wt)).toBe(false);
    expect(repo.git("worktree", "list")).not.toContain("--feat");
    expect(sha(path.join(main, "data/file.txt"))).toBe(dataHash);
    expect(fs.readFileSync(path.join(main, ".suite/verified/v.txt"), "utf-8")).toBe("v");
  });

  it("a branch with no new commits counts as merged and shared junctions do not make it dirty", () => {
    create();
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code, r.out).toBe(0);
  });

  it("falls back to default branch for worktrees created before base tracking", () => {
    create();
    repo.git("config", "--unset", "branch.feat.gitwt-base");
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code, r.out).toBe(0);
  });

  it("remove from inside the worktree is refused cleanly and nothing is deleted", () => {
    create();
    fs.mkdirSync(path.join(wt, "sub"), { recursive: true });
    for (const cwd of [wt, path.join(wt, "sub")]) {
      const r = run(cwd, "remove", "feat", "--yes");
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/inside the worktree/);
    }
    expect(fs.existsSync(path.join(wt, ".env"))).toBe(true);
    expect(fs.existsSync(path.join(main, "data/file.txt"))).toBe(true);
    expect(repo.git("worktree", "list")).toContain("--feat");
  });

  it("removes nested node_modules containing an outside junction without touching its target", () => {
    create();
    const outside = path.join(main, "..", path.basename(main) + "-outside");
    extra.push(outside);
    createFileStructure(outside, { "keep.txt": "keep" });
    createFileStructure(wt, { "node_modules/p/i.js": "1", "packages/a/node_modules/q/i.js": "2" });
    fs.symlinkSync(outside, path.join(wt, "node_modules/p/ext"), process.platform === "win32" ? "junction" : "dir");
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code, r.out).toBe(0);
    expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf-8")).toBe("keep");
  });
});
