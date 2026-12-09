import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createFileStructure } from "../helpers/mock-fs.js";

/**
 * Regressions for ways git-wt wrote to or deleted files OUTSIDE the worktree it
 * manages. Real git, real fs, real junctions, the built CLI, stdin not a TTY.
 */
const CLI = path.resolve(__dirname, "../../dist/index.cjs");

function run(cwd: string, ...args: string[]) {
  const r = spawnSync("node", [CLI, ...args], { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function runAsync(cwd: string, ...args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn("node", [CLI, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });
}

const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", a, { cwd, encoding: "utf-8", stdio: "pipe" }).trim();
const read = (f: string) => fs.readFileSync(f, "utf-8");
const isLink = (p: string) => {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

// dist/index.cjs is built once by tests/helpers/build-cli.ts (vitest globalSetup).

const cleanups: string[] = [];
afterEach(() => {
  for (const p of cleanups.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

/** A fresh `root/repo` with one commit containing `files`; returns paths and base branch. */
function setup(name: string, config: object, files: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `gwt-${name}-`));
  cleanups.push(root);
  const main = path.join(root, "repo");
  fs.mkdirSync(main);
  git(main, "init", "-q");
  git(main, "config", "user.email", "t@t.com");
  git(main, "config", "user.name", "t");
  createFileStructure(main, {
    "README.md": "readme\n",
    ".git-wt.json": JSON.stringify({ worktreeDir: "../{repo}--{branch}", ports: false, postCreate: [], ...config }),
    ...files,
  });
  git(main, "add", "-A");
  git(main, "commit", "-qm", "init");
  const base = git(main, "rev-parse", "--abbrev-ref", "HEAD");
  const create = (branch: string, cwd = main) => run(cwd, "create", branch, "--from", base, "--local");
  const wtPath = (branch: string) => path.join(root, `repo--${branch}`);
  const registered = () => git(main, "worktree", "list", "--porcelain");
  return { root, main, base, create, wtPath, registered };
}

describe("remove/merge never touch a directory that is not this worktree", () => {
  it("a clone sitting at a stale worktree path is refused by remove, with and without --force", () => {
    const { main, create, wtPath } = setup("clone", { files: [] });
    expect(create("feat").code).toBe(0);
    const wt = wtPath("feat");
    fs.rmSync(wt, { recursive: true, force: true });
    git(path.dirname(main), "clone", "-q", main, wt);
    fs.writeFileSync(path.join(wt, "precious.txt"), "keep");

    for (const flags of [["--yes"], ["--force"]]) {
      const r = run(main, "remove", "feat", ...flags);
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toMatch(/not this worktree/i);
      expect(r.out).toMatch(/left alone/i);
      expect(r.out).not.toMatch(/removed successfully/);
    }
    expect(fs.existsSync(path.join(wt, ".git", "HEAD"))).toBe(true);
    expect(read(path.join(wt, "precious.txt"))).toBe("keep");
  });

  it("an unrelated repo with untracked files at the path survives remove --force", () => {
    const { root, main, create, wtPath } = setup("unrel", { files: [] });
    expect(create("feat").code).toBe(0);
    const wt = wtPath("feat");
    fs.rmSync(wt, { recursive: true, force: true });
    fs.mkdirSync(wt);
    git(root, "init", "-q", wt);
    fs.writeFileSync(path.join(wt, "work.txt"), "untracked work");
    const r = run(main, "remove", "feat", "--force");
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toMatch(/not this worktree/i);
    expect(read(path.join(wt, "work.txt"))).toBe("untracked work");
    expect(fs.existsSync(path.join(wt, ".git"))).toBe(true);
  });

  it("another worktree of the same repo moved onto the path is refused (--force included)", () => {
    const { main, create, wtPath } = setup("moved", { files: [] });
    expect(create("a").code).toBe(0);
    expect(create("b").code).toBe(0);
    fs.rmSync(wtPath("a"), { recursive: true, force: true });
    fs.renameSync(wtPath("b"), wtPath("a"));
    fs.writeFileSync(path.join(wtPath("a"), "b-work.txt"), "b's work");
    const r = run(main, "remove", "a", "--force");
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toMatch(/not this worktree/i);
    expect(read(path.join(wtPath("a"), "b-work.txt"))).toBe("b's work");
  });

  it("merge refuses to run git merge inside a foreign repo; merge --remove deletes nothing", () => {
    const { main, base, create, wtPath } = setup("merge", { files: [] });
    expect(create("feat").code).toBe(0);
    const wt = wtPath("feat");
    fs.rmSync(wt, { recursive: true, force: true });
    git(path.dirname(main), "clone", "-q", main, wt);
    const head = git(wt, "rev-parse", "HEAD");
    for (const extra of [[], ["--remove"]]) {
      const r = run(main, "merge", "feat", "--into", base, ...extra);
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toMatch(/not this worktree/i);
    }
    expect(git(wt, "rev-parse", "HEAD")).toBe(head);
    expect(fs.existsSync(path.join(wt, ".git", "HEAD"))).toBe(true);
  });

  it("a directory with no .git (partial removal) needs --force, then is removed with its registration", () => {
    const { main, create, wtPath, registered } = setup("nogit", { files: [] });
    expect(create("feat").code).toBe(0);
    const wt = wtPath("feat");
    fs.rmSync(path.join(wt, ".git"));
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/--force/);
    expect(fs.existsSync(path.join(wt, "README.md"))).toBe(true);
    const f = run(main, "remove", "feat", "--force");
    expect(f.code, f.out).toBe(0);
    expect(fs.existsSync(wt)).toBe(false);
    expect(registered()).not.toContain("repo--feat");
  });

  it("a missing directory: only this registration is dropped, other stale ones stay", () => {
    const { main, create, wtPath, registered } = setup("missing", { files: [] });
    expect(create("feat").code).toBe(0);
    expect(create("other").code).toBe(0);
    fs.rmSync(wtPath("feat"), { recursive: true, force: true });
    fs.rmSync(wtPath("other"), { recursive: true, force: true });
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code, r.out).toBe(0);
    expect(registered()).not.toContain("repo--feat");
    expect(registered()).toContain("repo--other");
  });

  it("refuses to remove a worktree that contains another registered worktree (--force included)", () => {
    const { main, create, wtPath } = setup("nested", { files: [] });
    expect(create("outer").code).toBe(0);
    const inner = path.join(wtPath("outer"), "inner");
    git(main, "worktree", "add", "-q", inner, "-b", "inner");
    fs.writeFileSync(path.join(inner, "inner-work.txt"), "uncommitted");
    const r = run(main, "remove", "outer", "--force");
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toContain("inner");
    expect(read(path.join(inner, "inner-work.txt"))).toBe("uncommitted");
    expect(fs.existsSync(path.join(inner, ".git"))).toBe(true);
  });
});

describe("create never writes or deletes through a link into the main checkout", () => {
  it("nested symlink rules (.suite then .suite/verified) leave main's data intact", () => {
    const { main, create, wtPath } = setup(
      "nest",
      {
        files: [
          { pattern: ".suite", strategy: "symlink" },
          { pattern: ".suite/verified", strategy: "symlink" },
        ],
      },
      { ".gitignore": ".suite/\n" },
    );
    createFileStructure(main, { ".suite/verified/v.txt": "v", ".suite/other.txt": "o" });
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    expect(read(path.join(main, ".suite/verified/v.txt"))).toBe("v");
    expect(isLink(path.join(main, ".suite/verified"))).toBe(false);
    expect(isLink(path.join(wtPath("feat"), ".suite"))).toBe(true);
    expect(r.out).toMatch(/skipp/i);
  });

  it("apps + apps/*/data symlink rules leave main's apps/web/data intact", () => {
    const { main, create, wtPath } = setup(
      "apps",
      {
        files: [
          { pattern: "apps", strategy: "symlink" },
          { pattern: "apps/*/data", strategy: "symlink" },
          { pattern: "apps/*/.env", strategy: "copy" },
        ],
      },
      { ".gitignore": "apps/\n" },
    );
    createFileStructure(main, { "apps/web/data/d.txt": "d", "apps/web/.env": "PORT=3000\n" });
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    expect(read(path.join(main, "apps/web/data/d.txt"))).toBe("d");
    expect(isLink(path.join(main, "apps/web/data"))).toBe(false);
    expect(read(path.join(main, "apps/web/.env"))).toBe("PORT=3000\n");
    expect(isLink(path.join(wtPath("feat"), "apps"))).toBe(true);
  });

  for (const pattern of [".", "x/..", "./"]) {
    it(`a pattern resolving to the root ('${pattern}') is rejected and the checkout is left alone`, () => {
      const { main, create, wtPath } = setup("root", { files: [{ pattern, strategy: "symlink" }] }, { "x/k.txt": "k" });
      const r = create("feat");
      const wt = wtPath("feat");
      expect(r.out).toMatch(/unsafe/i);
      expect(isLink(wt)).toBe(false);
      expect(fs.existsSync(path.join(wt, ".git"))).toBe(true);
      expect(read(path.join(main, "README.md"))).toBe("readme\n");
    });
  }

  it("port and unique-env rewriting never edit main's .env files through an apps link", () => {
    const { main, create, wtPath } = setup(
      "ports",
      {
        files: [
          { pattern: ".env", strategy: "copy" },
          { pattern: "apps", strategy: "symlink" },
        ],
        ports: { basePort: 3000, increment: 100, envVars: ["PORT"] },
        env: { unique: { COMPOSE_PROJECT_NAME: "{repo}-{branch}" } },
      },
      { ".gitignore": ".env\napps/\n" },
    );
    createFileStructure(main, { ".env": "PORT=3000\n", "apps/web/.env": "PORT=3000\n" });
    for (const b of ["f1", "f2"]) {
      const r = create(b);
      expect(r.code, r.out).toBe(0);
    }
    expect(read(path.join(main, "apps/web/.env"))).toBe("PORT=3000\n");
    expect(read(path.join(main, ".env"))).toBe("PORT=3000\n");
    // the worktree's own copy is still rewritten
    expect(read(path.join(wtPath("f1"), ".env"))).toMatch(/PORT=3100\nCOMPOSE_PROJECT_NAME=repo-f1/);
  });
});

describe("shared JSON stores under parallel sessions", () => {
  it("concurrent creates lose no meta or port entry and never hit a JSON parse error", async () => {
    const { main, root, registered } = setup(
      "conc",
      { files: [], ports: { basePort: 3000, increment: 10, envVars: ["PORT"] } },
    );
    const base = git(main, "rev-parse", "--abbrev-ref", "HEAD");
    const names = Array.from({ length: 6 }, (_, i) => `c${i}`);
    const results = await Promise.all([
      ...names.map((n) => runAsync(main, "create", n, "--from", base, "--local")),
      runAsync(main, "list"),
      runAsync(main, "list"),
    ]);
    for (const r of results) {
      expect(r.code, r.out).toBe(0);
      expect(r.out).not.toMatch(/JSON|Unexpected (token|end)/);
    }
    const meta = JSON.parse(read(path.join(main, ".git", "git-wt-meta.json")));
    expect(Object.keys(meta.worktrees).sort()).toEqual(names);
    const ports = JSON.parse(read(path.join(main, ".git", "git-wt-ports.json")));
    expect(Object.keys(ports.allocations).sort()).toEqual(names);
    const offsets = names.map((n) => ports.allocations[n].offset);
    expect(new Set(offsets).size).toBe(names.length);
    for (const n of names) {
      expect(registered()).toContain(`repo--${n}`);
      expect(git(main, "config", `branch.${n}.gitwt-base`)).toBe(base);
    }
    expect(fs.readdirSync(path.join(main, ".git")).filter((f) => /\.lock$|\.tmp/.test(f))).toEqual([]);
    void root;
  }, 120_000);
});

describe("file rules never touch the worktree's .git", () => {
  for (const strategy of ["symlink", "copy"]) {
    it(`a '.*' ${strategy} rule leaves .git alone; commits in the worktree do not move main`, () => {
      const { main, base, create, wtPath } = setup("dotgit", { files: [{ pattern: ".*", strategy }] }, { ".env": "E=1\n" });
      const r = create("feat");
      expect(r.code, r.out).toBe(0);
      const wt = wtPath("feat");
      expect(isLink(path.join(wt, ".git"))).toBe(false);
      expect(fs.statSync(path.join(wt, ".git")).isFile()).toBe(true);
      const mainHead = git(main, "rev-parse", base);
      fs.writeFileSync(path.join(wt, "x.txt"), "x");
      git(wt, "add", "x.txt");
      git(wt, "commit", "-qm", "x");
      expect(git(main, "rev-parse", base)).toBe(mainHead);
      expect(git(main, "rev-parse", "--abbrev-ref", "HEAD")).toBe(base);
      expect(git(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat");
    });
  }
});
