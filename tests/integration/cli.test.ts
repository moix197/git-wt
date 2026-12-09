import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { spawn, spawnSync, execFileSync } from "node:child_process";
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

// dist/index.cjs is built once by tests/helpers/build-cli.ts (vitest globalSetup).

describe("git-wt CLI (non-interactive, real fs/git)", () => {
  let repo: MockGitRepo;
  let main: string;
  let wt: string;
  let base: string;
  let dataHash: string;
  const extra: string[] = [];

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

  /** Simulate a worktree created before base tracking: no git config base, no meta `from`. */
  const forgetBase = (branch = "feat") => {
    repo.git("config", "--unset", `branch.${branch}.gitwt-base`);
    const metaPath = path.join(main, ".git", "git-wt-meta.json");
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
    delete meta.worktrees[branch];
    fs.writeFileSync(metaPath, JSON.stringify(meta));
  };
  const commitInWt = () => {
    fs.writeFileSync(path.join(wt, "work.txt"), "w");
    gitWt("add", "work.txt");
    gitWt("commit", "-m", "work");
  };

  it("falls back to main/master for worktrees created before base tracking (no config, no meta)", () => {
    create();
    forgetBase();
    commitInWt();
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code).not.toBe(0);
    // proves the base came from the main/master fallback, not from recorded state
    expect(r.out).toContain(`not merged into '${base}'`);
    repo.git("merge", "--ff-only", "feat");
    const ok = run(main, "remove", "feat", "--yes");
    expect(ok.code, ok.out).toBe(0);
    expect(fs.existsSync(wt)).toBe(false);
  });

  it("falls back to origin/HEAD when nothing is recorded and there is no main/master", () => {
    create();
    forgetBase();
    commitInWt();
    repo.git("branch", "-m", base, "trunk");
    const bare = path.resolve(main, `../${path.basename(main)}-origin.git`);
    extra.push(bare);
    execFileSync("git", ["init", "--bare", "-q", bare]);
    repo.git("remote", "add", "origin", bare);
    repo.git("push", "-q", "origin", "trunk");
    repo.git("remote", "set-head", "origin", "trunk");
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("not merged into 'trunk'");
    expect(fs.existsSync(wt)).toBe(true);
  });

  it("uses the baseBranch config key when nothing is recorded", () => {
    create();
    forgetBase();
    commitInWt();
    repo.git("branch", "-m", base, "trunk");
    const none = run(main, "remove", "feat", "--yes");
    expect(none.code).not.toBe(0);
    expect(none.out).toMatch(/could not determine the base branch/);

    const cfgPath = path.join(main, ".git-wt.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
    fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, baseBranch: "trunk" }));
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("not merged into 'trunk'");
    repo.git("merge", "--ff-only", "feat");
    const ok = run(main, "remove", "feat", "--yes");
    expect(ok.code, ok.out).toBe(0);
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

  it.runIf(process.platform === "win32")("refuses when cwd is inside the worktree via an 8.3 short path", () => {
    create();
    fs.mkdirSync(path.join(wt, "sub"), { recursive: true });
    const short = execFileSync(
      "powershell",
      ["-NoProfile", "-Command", "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:GWT_P).ShortPath"],
      { encoding: "utf-8", env: { ...process.env, GWT_P: wt } },
    ).trim();
    if (short.toLowerCase() === wt.toLowerCase()) return; // 8.3 names disabled on this volume
    const r = run(path.join(short, "sub"), "remove", "feat", "--yes");
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/inside the worktree/);
    expect(r.out).not.toMatch(/\n\s+at /);
    expect(fs.existsSync(path.join(wt, ".env"))).toBe(true);
    expect(fs.existsSync(path.join(wt, "CLAUDE.md"))).toBe(true);
    expect(repo.git("worktree", "list")).toContain("--feat");
  });

  it("refuses a locked worktree; --force removes it and the registration", () => {
    create();
    repo.git("worktree", "lock", "--reason", "in use", wt);
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/locked/);
    expect(r.out).not.toMatch(/removed successfully/);
    expect(fs.existsSync(path.join(wt, ".env"))).toBe(true);
    const f = run(main, "remove", "feat", "--force");
    expect(f.code, f.out).toBe(0);
    expect(fs.existsSync(wt)).toBe(false);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain("--feat");
    expect(sha(path.join(main, "data/file.txt"))).toBe(dataHash);
  });

  it.runIf(process.platform === "win32")("a held directory makes removal fail cleanly; re-running is safe", async () => {
    create();
    fs.mkdirSync(path.join(wt, "sub"), { recursive: true });
    const holder = spawn("node", ["-e", "setInterval(() => {}, 1000)"], { cwd: path.join(wt, "sub"), stdio: "ignore" });
    try {
      await new Promise((res) => setTimeout(res, 500));
      const r = run(main, "remove", "feat", "--yes");
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/re-run/i);
      expect(r.out).not.toMatch(/\n\s+at /);
      expect(r.out).not.toMatch(/removed successfully/);
      expect(sha(path.join(main, "data/file.txt"))).toBe(dataHash);
      expect(fs.readFileSync(path.join(main, ".suite/verified/v.txt"), "utf-8")).toBe("v");
    } finally {
      holder.kill();
      await new Promise((res) => holder.once("exit", res));
    }
    const again = run(main, "remove", "feat", "--force");
    expect(again.code, again.out).toBe(0);
    expect(fs.existsSync(wt)).toBe(false);
    expect(repo.git("worktree", "list", "--porcelain")).not.toContain("--feat");
    expect(sha(path.join(main, "data/file.txt"))).toBe(dataHash);
    expect(fs.readFileSync(path.join(main, ".suite/verified/v.txt"), "utf-8")).toBe("v");
  }, 30_000);

  it("merge --remove from inside the feature worktree: merge stands, removal skipped with guidance", () => {
    create();
    commitInWt();
    const r = run(wt, "merge", "feat", "--remove");
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/Successfully merged/);
    expect(r.out).toContain("git-wt remove feat");
    expect(r.out).not.toMatch(/\n\s+at /);
    repo.git("merge-base", "--is-ancestor", "feat", base); // throws if not merged
    expect(fs.existsSync(path.join(wt, "work.txt"))).toBe(true);
  });

  it("ports: false — list shows no port and remove leaves the ports file alone", () => {
    create();
    const portsPath = path.join(main, ".git", "git-wt-ports.json");
    const portsJson = JSON.stringify({ allocations: { feat: { branch: "feat", offset: 1 } }, nextOffset: 2 });
    fs.writeFileSync(portsPath, portsJson);
    const l = run(main, "list");
    expect(l.code, l.out).toBe(0);
    const row = l.out.split("\n").find((x) => x.startsWith("feat"))!;
    expect(row).toBeDefined();
    expect(row).not.toContain("3100");
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code, r.out).toBe(0);
    expect(fs.readFileSync(portsPath, "utf-8")).toBe(portsJson);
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

  describe("refuses to run with a redirected git environment (e.g. from inside a git hook)", () => {
    const REDIRECTING = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"];
    const runEnv = (cwd: string, set: Record<string, string>, ...args: string[]) => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const k of Object.keys(env)) if (REDIRECTING.includes(k.toUpperCase())) delete env[k];
      const r = spawnSync("node", [CLI, ...args], { cwd, env: { ...env, ...set }, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
      return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
    };
    const noWorktree = () => {
      expect(fs.existsSync(wt)).toBe(false);
      expect(repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
      expect(repo.git("branch", "--list", "feat")).toBe("");
    };

    it("GIT_INDEX_FILE pointing at main's index: create exits non-zero, names it, main's index bytes unchanged", () => {
      const index = path.join(main, ".git", "index");
      const before = fs.readFileSync(index);
      const r = runEnv(main, { GIT_INDEX_FILE: index }, "create", "feat", "--from", base, "--local");
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toContain("GIT_INDEX_FILE");
      expect(r.out).toMatch(/redirected git environment/);
      expect(fs.readFileSync(index).equals(before)).toBe(true);
      noWorktree();
    });

    it("GIT_DIR set with cwd in a subdirectory: create exits non-zero, names it, nothing created", () => {
      createFileStructure(main, { "sub/x.txt": "x" });
      repo.git("add", "sub");
      repo.git("commit", "-qm", "sub");
      const index = path.join(main, ".git", "index");
      const before = fs.readFileSync(index);
      const r = runEnv(path.join(main, "sub"), { GIT_DIR: path.join(main, ".git") }, "create", "feat", "--from", base, "--local");
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toContain("GIT_DIR");
      expect(fs.readFileSync(index).equals(before)).toBe(true);
      noWorktree();
      expect(fs.existsSync(path.join(main, "sub", ".git-wt.json"))).toBe(false);
    });

    it("--help and --version still work with them set", () => {
      const set = { GIT_DIR: path.join(main, ".git"), GIT_INDEX_FILE: path.join(main, ".git", "index") };
      const h = runEnv(main, set, "--help");
      expect(h.code, h.out).toBe(0);
      expect(h.out).toContain("Usage: git-wt");
      const v = runEnv(main, set, "--version");
      expect(v.code, v.out).toBe(0);
      const ch = runEnv(main, set, "create", "--help");
      expect(ch.code, ch.out).toBe(0);
    });
  });
});

describe("git-wt CLI data-loss regressions (real fs/git)", () => {
  const cleanups: string[] = [];
  const tmp = (name: string) => {
    const p = fs.mkdtempSync(path.join(os.tmpdir(), `gwt-${name}-`));
    cleanups.push(p);
    return p;
  };
  const git = (cwd: string, ...a: string[]) =>
    execFileSync("git", a, { cwd, encoding: "utf-8", stdio: "pipe" }).trim();
  const initRepo = (dir: string, files: Record<string, string>, extraInit: string[] = []) => {
    git(path.dirname(dir), "init", "-q", ...extraInit, path.basename(dir));
    git(dir, "config", "user.email", "t@t.com");
    git(dir, "config", "user.name", "t");
    createFileStructure(dir, files);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "init");
    return git(dir, "rev-parse", "--abbrev-ref", "HEAD");
  };
  const cfg = (o: object) => JSON.stringify({ ports: false, postCreate: [], ...o });

  afterEach(() => {
    for (const p of cleanups.splice(0)) fs.rmSync(p, { recursive: true, force: true });
  });

  it("a NON-ignored dir is neither linked nor written to info/exclude; untracked work under that path elsewhere still blocks remove", () => {
    const root = tmp("excl");
    const main = path.join(root, "repo");
    fs.mkdirSync(main);
    const base = initRepo(main, {
      ".git-wt.json": cfg({ worktreeDir: "../{repo}--{branch}", files: [{ pattern: "shared", strategy: "symlink" }] }),
    });
    createFileStructure(main, { "shared/s.txt": "main-untracked" });

    const c = run(main, "create", "feat", "--from", base, "--local");
    expect(c.code, c.out).toBe(0);
    expect(c.out).toMatch(/'shared' \(symlink\): it is not gitignored in the main checkout, so it was not linked/);
    const feat = path.join(root, "repo--feat");
    expect(fs.existsSync(path.join(feat, "shared"))).toBe(false);
    const exclude = path.join(main, ".git/info/exclude");
    expect(fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf-8") : "").not.toMatch(/shared/);
    // still visible in the main checkout
    expect(git(main, "status", "--porcelain", "-uall")).toContain("shared/s.txt");

    // another worktree with real (unlinked) untracked work under shared/
    const other = path.join(root, "repo--other");
    git(main, "worktree", "add", "-q", other, "-b", "other");
    createFileStructure(other, { "shared/work.txt": "precious" });
    const r = run(main, "remove", "other", "--yes");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("shared/work.txt");
    expect(fs.readFileSync(path.join(other, "shared/work.txt"), "utf-8")).toBe("precious");

    // the linked dir's content is not the worktree's work: feat removes cleanly, target intact
    const ok = run(main, "remove", "feat", "--yes");
    expect(ok.code, ok.out).toBe(0);
    expect(fs.existsSync(feat)).toBe(false);
    expect(fs.readFileSync(path.join(main, "shared/s.txt"), "utf-8")).toBe("main-untracked");
  });

  it("a hand-made junction to an untracked, non-ignored .claude does not surface main's working-copy changes as dirty", () => {
    const root = tmp("claude");
    const main = path.join(root, "repo");
    fs.mkdirSync(main);
    const base = initRepo(main, {
      ".git-wt.json": cfg({ worktreeDir: "../{repo}--{branch}", files: [] }),
    });
    createFileStructure(main, { ".claude/settings.json": "{}\n" }); // untracked, not ignored
    expect(run(main, "create", "feat", "--from", base, "--local").code).toBe(0);
    const feat = path.join(root, "repo--feat");
    // file rules no longer link a non-ignored path; a user's own link is still only unlinked by remove
    fs.symlinkSync(path.join(main, ".claude"), path.join(feat, ".claude"), process.platform === "win32" ? "junction" : "dir");
    createFileStructure(main, { ".claude/settings.json": "{\"x\":1}\n", ".claude/settings.local.json": "{}\n" });
    expect(git(feat, "status", "--porcelain", "-uall")).toMatch(/\.claude\//); // git does see them
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code, r.out).toBe(0);
    expect(fs.readFileSync(path.join(main, ".claude/settings.local.json"), "utf-8")).toBe("{}\n");
    expect(fs.readFileSync(path.join(main, ".claude/settings.json"), "utf-8")).toBe("{\"x\":1}\n");
  });

  it("a worktree whose .git file is missing is refused instead of trusting the parent repo's status", () => {
    const root = tmp("nogit");
    const main = path.join(root, "repo");
    fs.mkdirSync(main);
    const base = initRepo(main, {
      ".gitignore": ".worktrees/\n",
      "README.md": "orig\n",
      ".git-wt.json": cfg({ worktreeDir: ".worktrees/{branch}", files: [] }),
    });
    expect(run(main, "create", "feat", "--from", base, "--local").code).toBe(0);
    const feat = path.join(main, ".worktrees/feat");
    fs.writeFileSync(path.join(feat, "README.md"), "modified\n");
    fs.writeFileSync(path.join(feat, "notes.txt"), "untracked\n");
    fs.rmSync(path.join(feat, ".git"));
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/\.git/);
    expect(r.out).toMatch(/--force/);
    expect(fs.readFileSync(path.join(feat, "README.md"), "utf-8")).toBe("modified\n");
    expect(fs.readFileSync(path.join(feat, "notes.txt"), "utf-8")).toBe("untracked\n");
  });

  it("inside a submodule: worktree lands next to the submodule checkout; its main worktree can never be removed", () => {
    const root = tmp("sub");
    const subsrc = path.join(root, "subsrc");
    fs.mkdirSync(subsrc);
    const subBase = initRepo(subsrc, {
      ".git-wt.json": cfg({ worktreeDir: "../{repo}--{branch}", files: [] }),
    });
    const sup = path.join(root, "super");
    fs.mkdirSync(sup);
    initRepo(sup, { "README.md": "super\n" });
    git(sup, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "../subsrc", "sub");
    git(sup, "commit", "-qm", "add sub");
    const sub = path.join(sup, "sub");
    git(sub, "checkout", "-q", "-B", subBase);

    const c = run(sub, "create", "f", "--from", subBase, "--local");
    expect(c.code, c.out).toBe(0);
    const f = path.join(sup, "sub--f");
    expect(fs.existsSync(path.join(f, ".git-wt.json"))).toBe(true);
    expect(fs.existsSync(path.join(sup, ".git", "modules--f"))).toBe(false);

    const modDir = path.join(sup, ".git", "modules", "sub");
    for (const cwd of [f, sup]) {
      // from `sup` the main worktree of the *super* repo is targeted
      const r = run(cwd, "remove", subBase, "--yes");
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/main/);
      const rf = run(cwd, "remove", subBase, "--force");
      expect(rf.code).not.toBe(0);
    }
    expect(fs.existsSync(path.join(modDir, "HEAD"))).toBe(true);
    expect(fs.existsSync(path.join(sub, ".git-wt.json"))).toBe(true);

    const ok = run(sub, "remove", "f", "--yes");
    expect(ok.code, ok.out).toBe(0);
    expect(fs.existsSync(f)).toBe(false);
    expect(fs.existsSync(path.join(modDir, "HEAD"))).toBe(true);
  });

  it("with --separate-git-dir: worktree lands next to the checkout; main worktree and git dir are protected", () => {
    const root = tmp("sep");
    const main = path.join(root, "repo");
    const gd = path.join(root, "gd");
    const base = initRepo(main, {
      ".git-wt.json": cfg({ worktreeDir: "../{repo}--{branch}", files: [] }),
    }, [`--separate-git-dir=${gd}`]);
    const c = run(main, "create", "f", "--from", base, "--local");
    expect(c.code, c.out).toBe(0);
    const f = path.join(root, "repo--f");
    expect(fs.existsSync(path.join(f, ".git-wt.json"))).toBe(true);

    for (const flag of ["--yes", "--force"]) {
      const r = run(f, "remove", base, flag);
      expect(r.code).not.toBe(0);
    }
    expect(fs.existsSync(path.join(gd, "HEAD"))).toBe(true);
    expect(fs.existsSync(path.join(main, ".git-wt.json"))).toBe(true);

    const ok = run(main, "remove", "f", "--yes");
    expect(ok.code, ok.out).toBe(0);
    expect(fs.existsSync(f)).toBe(false);
  });

  it("a bare repository gives a clear error, not a stack trace", () => {
    const root = tmp("bare");
    const bare = path.join(root, "b.git");
    git(root, "init", "-q", "--bare", "b.git");
    const r = run(bare, "create", "x", "--from", "main", "--local");
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/bare/);
    expect(r.out).not.toMatch(/\n\s+at /);
  });
});
