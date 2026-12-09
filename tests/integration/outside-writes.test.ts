import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createFileStructure } from "../helpers/mock-fs.js";
import { DEFAULT_CONFIG } from "../../src/constants.js";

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

  it("a directory with no .git and no removal marker is refused, --force included", () => {
    const { main, create, wtPath, registered } = setup("nogit", { files: [] });
    expect(create("feat").code).toBe(0);
    const wt = wtPath("feat");
    fs.rmSync(path.join(wt, ".git"));
    for (const flags of [["--yes"], ["--force"]]) {
      const r = run(main, "remove", "feat", ...flags);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/--force does not override/);
    }
    expect(fs.existsSync(path.join(wt, "README.md"))).toBe(true);
    expect(registered()).toContain("repo--feat");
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

/** Unlink a junction created by a test before the temp root is deleted. */
function unlinkLater(p: string) {
  cleanups.unshift(p);
}

function shortPath(p: string): string {
  return execFileSync(
    "powershell",
    ["-NoProfile", "-Command", "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:GWT_P).ShortPath"],
    { encoding: "utf-8", env: { ...process.env, GWT_P: p } },
  ).trim();
}

describe("merge only ever acts on the target's own checkout", () => {
  function devSetup(name: string) {
    const s = setup(name, { worktreeDir: ".worktrees/{branch}", files: [] }, { ".gitignore": ".worktrees/\n" });
    expect(s.create("develop").code).toBe(0);
    const dev = path.join(s.main, ".worktrees", "develop");
    const c = run(s.main, "create", "feat", "--from", "develop", "--local");
    expect(c.code, c.out).toBe(0);
    const feat = path.join(s.main, ".worktrees", "feat");
    fs.writeFileSync(path.join(feat, "feature.txt"), "f");
    git(feat, "add", "feature.txt");
    git(feat, "commit", "-qm", "feature");
    return { ...s, dev, feat };
  }

  it("a target worktree with no .git is refused; main and develop do not move", () => {
    const { main, base, dev } = devSetup("mtgt");
    const mainHead = git(main, "rev-parse", base);
    const devHead = git(main, "rev-parse", "develop");
    fs.rmSync(path.join(dev, ".git"));
    const r = run(main, "merge", "feat");
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).not.toMatch(/Successfully merged/);
    expect(git(main, "rev-parse", base)).toBe(mainHead);
    expect(git(main, "rev-parse", "develop")).toBe(devHead);
    expect(fs.existsSync(path.join(main, "feature.txt"))).toBe(false);
  });

  it("a foreign clone at the target path is refused, --pull included", () => {
    const { main, dev } = devSetup("mclone");
    fs.rmSync(dev, { recursive: true, force: true });
    git(path.dirname(main), "clone", "-q", main, dev);
    git(dev, "checkout", "-q", "-b", "develop");
    const head = git(dev, "rev-parse", "HEAD");
    for (const extra of [[], ["--pull"]]) {
      const r = run(main, "merge", "feat", ...extra);
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toMatch(/not this worktree/i);
    }
    expect(git(dev, "rev-parse", "HEAD")).toBe(head);
    expect(git(dev, "reflog").split("\n")).toHaveLength(2); // clone + checkout, nothing pulled or merged
  });

  it("a healthy target worktree still works: develop is fast-forwarded", () => {
    const { main, base, dev, feat } = devSetup("mok");
    const mainHead = git(main, "rev-parse", base);
    const r = run(main, "merge", "feat");
    expect(r.code, r.out).toBe(0);
    expect(git(dev, "rev-parse", "HEAD")).toBe(git(feat, "rev-parse", "HEAD"));
    expect(git(main, "rev-parse", base)).toBe(mainHead);
  });
});

describe("remove never deletes another worktree's directory through a link", () => {
  function linkSetup(name: string) {
    const s = setup(name, { files: [{ pattern: ".env", strategy: "copy" }] }, { ".gitignore": ".env\n" });
    fs.writeFileSync(path.join(s.main, ".env"), "SECRET=b\n");
    expect(s.create("b").code).toBe(0);
    return s;
  }

  it("an entry whose path leads into b's directory through a junction ancestor is refused (--force included)", () => {
    const { root, main, wtPath, registered } = linkSetup("anc");
    const e = path.join(root, "E");
    git(main, "worktree", "add", "-q", path.join(e, "repo--b"), "-b", "c");
    fs.rmSync(e, { recursive: true, force: true });
    fs.symlinkSync(root, e, "junction");
    unlinkLater(e);
    for (const flags of [["--yes"], ["--force"]]) {
      const r = run(main, "remove", "c", ...flags);
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).not.toMatch(/removed successfully/);
      expect(read(path.join(wtPath("b"), ".env"))).toBe("SECRET=b\n");
      expect(fs.existsSync(path.join(wtPath("b"), ".git"))).toBe(true);
    }
    expect(registered()).toContain("repo--b");
    expect(git(wtPath("b"), "status", "--porcelain")).toBe("");
  });

  it("a registered path that is itself a junction to b is refused; b and its admin dir stay", () => {
    const { main, create, wtPath, registered } = linkSetup("self");
    expect(create("c").code).toBe(0);
    fs.rmSync(wtPath("c"), { recursive: true, force: true });
    fs.symlinkSync(wtPath("b"), wtPath("c"), "junction");
    unlinkLater(wtPath("c"));
    const r = run(main, "remove", "c", "--force");
    expect(r.code, r.out).not.toBe(0);
    expect(read(path.join(wtPath("b"), ".env"))).toBe("SECRET=b\n");
    expect(registered()).toContain("repo--b");
    expect(git(wtPath("b"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("b");
  });

  it("a registered path that is a junction to an unrelated dir: only the link and this registration go", () => {
    const { root, main, create, wtPath, registered } = linkSetup("selfx");
    expect(create("c").code).toBe(0);
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, "precious.txt"), "keep");
    fs.rmSync(wtPath("c"), { recursive: true, force: true });
    fs.symlinkSync(elsewhere, wtPath("c"), "junction");
    unlinkLater(wtPath("c"));
    const r = run(main, "remove", "c", "--yes");
    expect(r.code, r.out).toBe(0);
    expect(fs.existsSync(wtPath("c"))).toBe(false);
    expect(read(path.join(elsewhere, "precious.txt"))).toBe("keep");
    expect(registered()).not.toContain("repo--c");
    expect(registered()).toContain("repo--b");
    expect(read(path.join(wtPath("b"), ".env"))).toBe("SECRET=b\n");
  });

  it.runIf(process.platform === "win32")("a worktree registered under its 8.3 short path is still recognised and removed", () => {
    const { root, main, registered } = setup("short83", { files: [] });
    const short = shortPath(root);
    if (short.toLowerCase() === root.toLowerCase()) return; // 8.3 names disabled on this volume
    // git realpaths the path on `worktree add`; a registration in 8.3 form (older git,
    // `worktree repair`, hand edits) is simulated by rewriting the admin gitdir file.
    git(main, "worktree", "add", "-q", path.join(root, "repo--s"), "-b", "s");
    const shortWt = path.join(short, "repo--s");
    fs.writeFileSync(path.join(main, ".git", "worktrees", "repo--s", "gitdir"), `${shortWt.replace(/\\/g, "/")}/.git\r\n`);
    expect(registered()).toContain(shortWt.replace(/\\/g, "/"));
    const r = run(main, "remove", "s", "--yes");
    expect(r.code, r.out).toBe(0);
    expect(fs.existsSync(path.join(root, "repo--s"))).toBe(false);
    expect(registered()).not.toContain("repo--s");
  });
});

describe("file rules never replace a path that is tracked in the worktree", () => {
  it("default rules over tracked .claude/.vscode/CLAUDE.md: real copies; git commands in the worktree leave main alone", () => {
    const { main, create, wtPath } = setup(
      "tracked",
      { files: [...DEFAULT_CONFIG.files, { pattern: "data", strategy: "symlink" }] },
      { ".claude/a.md": "committed", ".vscode/settings.json": "{}", "CLAUDE.md": "committed claude", ".gitignore": "data/\n" },
    );
    createFileStructure(main, { "data/d.txt": "d" });
    fs.writeFileSync(path.join(main, ".claude/a.md"), "main edit");
    fs.writeFileSync(path.join(main, ".claude/settings.local.json"), "local");
    fs.writeFileSync(path.join(main, "CLAUDE.md"), "main claude edit");
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/'\.claude' \(symlink\): it is tracked/);
    const wt = wtPath("feat");
    for (const p of [".claude", ".vscode", "CLAUDE.md"]) expect(isLink(path.join(wt, p)), p).toBe(false);
    expect(fs.lstatSync(path.join(wt, ".claude")).isDirectory()).toBe(true);
    expect(read(path.join(wt, ".claude/a.md"))).toBe("committed");
    expect(read(path.join(wt, "CLAUDE.md"))).toBe("committed claude");
    expect(isLink(path.join(wt, "data"))).toBe(true); // ignored: still linked
    expect(git(wt, "status", "--porcelain")).toBe("");

    const mainIntact = () => {
      expect(read(path.join(main, ".claude/a.md"))).toBe("main edit");
      expect(read(path.join(main, ".claude/settings.local.json"))).toBe("local");
      expect(read(path.join(main, "CLAUDE.md"))).toBe("main claude edit");
      expect(read(path.join(main, "data/d.txt"))).toBe("d");
    };
    git(wt, "stash");
    mainIntact();
    git(wt, "checkout", "--", ".");
    mainIntact();
    git(wt, "clean", "-fd");
    mainIntact();
    fs.writeFileSync(path.join(wt, ".claude/a.md"), "wt edit");
    git(wt, "commit", "-qam", "wt");
    mainIntact();
    expect(git(wt, "show", "HEAD:.claude/a.md")).toBe("wt edit");
  });

  it("a copy rule over a tracked file is skipped too: the fresh worktree stays clean", () => {
    const { main, create, wtPath } = setup(
      "trackedcopy",
      { files: [{ pattern: "cfg.json", strategy: "copy" }, { pattern: ".env", strategy: "copy" }] },
      { "cfg.json": "committed", ".gitignore": ".env\n" },
    );
    fs.writeFileSync(path.join(main, "cfg.json"), "main edit");
    fs.writeFileSync(path.join(main, ".env"), "SECRET=1");
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/'cfg\.json' \(copy\): it is tracked/);
    const wt = wtPath("feat");
    expect(read(path.join(wt, "cfg.json"))).toBe("committed");
    expect(read(path.join(wt, ".env"))).toBe("SECRET=1");
    expect(git(wt, "status", "--porcelain")).toBe("");
  });
});

describe("symlink rules only link paths git ignores in the main checkout", () => {
  const linkRules = { files: [...DEFAULT_CONFIG.files, { pattern: "data", strategy: "symlink" }, { pattern: ".suite/verified", strategy: "symlink" }] };
  const mainFiles = { "data/d.txt": "d", ".suite/verified/v.txt": "v", ".claude/settings.local.json": "local", ".vscode/s.json": "{}" };
  const mainIntact = (main: string) => {
    for (const [f, c] of Object.entries(mainFiles)) expect(read(path.join(main, f)), f).toBe(c);
  };

  it("untracked, non-ignored data/.suite/verified/.claude/.vscode are not linked; add -A + reset --hard / stash leave main alone", () => {
    const { main, create, wtPath } = setup("noign", linkRules);
    createFileStructure(main, mainFiles);
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    for (const p of ["data", ".suite/verified", ".claude", ".vscode"]) {
      expect(fs.existsSync(path.join(wt, p)), p).toBe(false);
      expect(r.out).toContain(`'${p}' (symlink): it is not gitignored in the main checkout, so it was not linked`);
    }
    expect(r.out).toMatch(/add it to \.gitignore in the main checkout to share it/i);
    expect(git(wt, "status", "--porcelain")).toBe("");

    fs.writeFileSync(path.join(wt, "new.txt"), "n");
    git(wt, "add", "-A");
    git(wt, "reset", "--hard");
    mainIntact(main);
    fs.writeFileSync(path.join(wt, "new2.txt"), "n");
    git(wt, "add", "-A");
    git(wt, "stash");
    mainIntact(main);
    git(wt, "stash", "pop");
    mainIntact(main);
  });

  it("ignored data/ and .suite/verified/ (trailing slash) are still linked, status clean, and survive add -A + reset --hard", () => {
    const { main, create, wtPath } = setup("ign", linkRules, { ".gitignore": "data/\n.suite/verified/\n" });
    createFileStructure(main, mainFiles);
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    expect(isLink(path.join(wt, "data"))).toBe(true);
    expect(isLink(path.join(wt, ".suite/verified"))).toBe(true);
    expect(read(path.join(wt, "data/d.txt"))).toBe("d");
    expect(git(wt, "status", "--porcelain", "-uall")).toBe("");
    fs.writeFileSync(path.join(wt, "new.txt"), "n");
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "x");
    git(wt, "reset", "--hard", "HEAD~1");
    mainIntact(main);
  });

  it("ignored only in main's uncommitted .gitignore: linked through the exclude fallback, survives add -A + reset --hard", () => {
    const { main, create, wtPath } = setup("ignmain", linkRules);
    createFileStructure(main, mainFiles);
    fs.writeFileSync(path.join(main, ".gitignore"), "data/\n");
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    expect(isLink(path.join(wt, "data"))).toBe(true);
    expect(read(path.join(main, ".git/info/exclude"))).toContain("/data\n");
    expect(git(wt, "status", "--porcelain", "-uall")).toBe("");
    git(wt, "add", "-A");
    git(wt, "reset", "--hard");
    mainIntact(main);
  });

  it("ignored data/ tracked under data/ by another branch is not linked; checking that branch out cannot touch main", () => {
    const { main, base, create, wtPath } = setup("histdir", linkRules, { ".gitignore": "data/\n" });
    git(main, "checkout", "-q", "-b", "old");
    createFileStructure(main, { "data/sentinel.txt": "old sentinel" });
    git(main, "add", "-f", "data/sentinel.txt");
    git(main, "commit", "-qm", "old tracks data/sentinel.txt");
    const oldCommit = git(main, "rev-parse", "--short", "HEAD");
    git(main, "checkout", "-q", base);
    createFileStructure(main, { ...mainFiles, "data/sentinel.txt": "main sentinel" });
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    expect(fs.existsSync(path.join(wt, "data"))).toBe(false);
    expect(r.out).toMatch(/'data' \(symlink\): commit \w+ tracks it/);
    expect(r.out).toContain(oldCommit);
    git(wt, "checkout", "-q", "old");
    expect(read(path.join(main, "data/sentinel.txt"))).toBe("main sentinel");
    git(wt, "checkout", "-q", "feat");
    expect(read(path.join(main, "data/sentinel.txt"))).toBe("main sentinel");
    mainIntact(main);
  });

  it("ignored data/ that another branch tracks as a file is not linked; checking it out cannot delete main's data", () => {
    const { main, base, create, wtPath } = setup("histfile", linkRules, { ".gitignore": "data/\n" });
    git(main, "checkout", "-q", "-b", "old");
    fs.writeFileSync(path.join(main, "data"), "a file");
    git(main, "add", "data");
    git(main, "commit", "-qm", "old tracks data as a file");
    git(main, "checkout", "-q", base);
    createFileStructure(main, mainFiles);
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    expect(fs.existsSync(path.join(wt, "data"))).toBe(false);
    git(wt, "checkout", "-q", "old");
    git(wt, "checkout", "-q", "feat");
    mainIntact(main);
  });

  /** main ignores data/ and .suite/verified/ only from its second commit on; `old` is the first, which never tracked either. */
  function setupOldBranch(name: string) {
    const s = setup(name, linkRules);
    git(s.main, "branch", "old");
    fs.writeFileSync(path.join(s.main, ".gitignore"), "data/\n.suite/verified/\n");
    git(s.main, "add", ".gitignore");
    git(s.main, "commit", "-qm", "ignore data");
    createFileStructure(s.main, mainFiles);
    const r = s.create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = s.wtPath("feat");
    expect(isLink(path.join(wt, "data"))).toBe(true);
    expect(isLink(path.join(wt, ".suite/verified"))).toBe(true);
    return { ...s, wt };
  }

  it("checking out an older branch that does not ignore the linked paths, add -A + commit, back: main intact", () => {
    const { main, wt } = setupOldBranch("oldcommit");
    expect(read(path.join(main, ".git/info/exclude"))).toMatch(/^\/data$/m);
    expect(read(path.join(main, ".git/info/exclude"))).toMatch(/^\/\.suite\/verified$/m);
    git(wt, "checkout", "-q", "old");
    expect(git(wt, "status", "--porcelain", "-uall")).toBe("");
    fs.writeFileSync(path.join(wt, "wip.txt"), "w");
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "wip");
    expect(git(wt, "show", "--name-only", "--format=", "HEAD")).toBe("wip.txt");
    git(wt, "checkout", "-q", "feat");
    mainIntact(main);
  });

  it("checking out an older branch that does not ignore the linked paths, add -A + reset --hard: main intact", () => {
    const { main, wt } = setupOldBranch("oldreset");
    git(wt, "checkout", "-q", "old");
    git(wt, "add", "-A");
    git(wt, "reset", "--hard");
    mainIntact(main);
    git(wt, "checkout", "-q", "feat");
    mainIntact(main);
  });

  it("ignored on the worktree's branch but not in the main checkout: not linked, and nothing written to info/exclude", () => {
    const { main, create, wtPath } = setup("branchonly", linkRules, { ".gitignore": "data/\n.suite/verified/\n" });
    createFileStructure(main, mainFiles);
    fs.writeFileSync(path.join(main, ".gitignore"), "# nothing ignored here\n");
    const exclude = path.join(main, ".git/info/exclude");
    const before = fs.existsSync(exclude) ? read(exclude) : "";
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    for (const p of ["data", ".suite/verified"]) {
      expect(fs.existsSync(path.join(wt, p)), p).toBe(false);
      expect(r.out).toContain(`'${p}' (symlink): it is not gitignored in the main checkout, so it was not linked`);
    }
    expect(fs.existsSync(exclude) ? read(exclude) : "").toBe(before);
    expect(git(main, "status", "--porcelain", "-uall")).toContain("data/d.txt");
  });

  it("the exclude line is written once across repeated and parallel creates, keeping the user's lines", async () => {
    const { main, create, base } = setup("exclonce", linkRules, { ".gitignore": "data/\n.suite/verified/\n" });
    createFileStructure(main, mainFiles);
    const exclude = path.join(main, ".git/info/exclude");
    fs.writeFileSync(exclude, "# user\r\n*.tmp\r\n");
    for (const b of ["s1", "s2"]) {
      const r = create(b);
      expect(r.code, r.out).toBe(0);
    }
    const rs = await Promise.all(["p1", "p2", "p3"].map((b) => runAsync(main, "create", b, "--from", base, "--local")));
    for (const r of rs) expect(r.code, r.out).toBe(0);
    expect(read(exclude)).toBe("# user\r\n*.tmp\r\n/data\n/.suite/verified\n");
    mainIntact(main);
  });

  it("a ref that tracks the parent '.suite' as a file blocks linking .suite/verified; checkout there and back: main intact", () => {
    const { main, base, create, wtPath } = setup("ancfile", linkRules, { ".gitignore": ".suite/verified/\n" });
    git(main, "checkout", "-q", "-b", "old");
    fs.writeFileSync(path.join(main, ".suite"), "a file");
    git(main, "add", ".suite");
    git(main, "commit", "-qm", "old tracks .suite as a file");
    const oldCommit = git(main, "rev-parse", "--short", "HEAD");
    git(main, "checkout", "-q", base);
    createFileStructure(main, mainFiles);
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    expect(fs.existsSync(path.join(wt, ".suite/verified"))).toBe(false);
    expect(r.out).toContain(`'.suite/verified' (symlink): commit ${oldCommit} adds, changes or removes '.suite' as a file`);
    git(wt, "checkout", "-q", "old");
    git(wt, "checkout", "-q", "feat");
    mainIntact(main);
  });

  it("a ref where '.suite' is an ordinary directory with other tracked files does not block linking .suite/verified", () => {
    const { main, base, create, wtPath } = setup("ancdir", linkRules, { ".gitignore": ".suite/verified/\n" });
    git(main, "checkout", "-q", "-b", "other");
    createFileStructure(main, { ".suite/other.txt": "o", ".suite/deep/er/x.txt": "x" });
    git(main, "add", ".suite");
    git(main, "commit", "-qm", "other tracks files under .suite");
    git(main, "checkout", "-q", base);
    createFileStructure(main, mainFiles);
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    expect(isLink(path.join(wt, ".suite/verified"))).toBe(true);
    git(wt, "checkout", "-q", "other");
    git(wt, "checkout", "-q", "feat");
    mainIntact(main);
  });

  it("a commit reachable only from the reflog that tracked data/ blocks linking it; checkout there and back: main intact", () => {
    const { main, create, wtPath } = setup("reflog", linkRules, { ".gitignore": "data/\n" });
    createFileStructure(main, { "data/sentinel.txt": "main sentinel" });
    git(main, "add", "-f", "data/sentinel.txt");
    git(main, "commit", "-qm", "tracks data/sentinel.txt");
    const sha = git(main, "rev-parse", "HEAD");
    git(main, "reset", "-q", "HEAD~1");
    createFileStructure(main, mainFiles);
    expect(git(main, "branch", "-a", "--contains", sha)).toBe("");
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    expect(fs.existsSync(path.join(wt, "data"))).toBe(false);
    expect(r.out).toContain(`'data' (symlink): commit ${sha.slice(0, 7)}`);
    git(wt, "checkout", "-q", sha);
    git(wt, "checkout", "-q", "feat");
    expect(read(path.join(main, "data/sentinel.txt"))).toBe("main sentinel");
    mainIntact(main);
  });

  it("an older stash entry (stash@{1}) that tracked data/ blocks linking it", () => {
    const { main, create, wtPath } = setup("stash", linkRules, { ".gitignore": "data/\n" });
    createFileStructure(main, { "data/stashed.txt": "s" });
    git(main, "add", "-f", "data/stashed.txt");
    git(main, "stash", "-q");
    fs.writeFileSync(path.join(main, "README.md"), "changed\n");
    git(main, "stash", "-q");
    expect(git(main, "stash", "list").split("\n")).toHaveLength(2);
    createFileStructure(main, mainFiles);
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    expect(fs.existsSync(path.join(wtPath("feat"), "data"))).toBe(false);
    expect(r.out).toMatch(/'data' \(symlink\): commit \w+ tracks it/);
    mainIntact(main);
  });

  /** Commit `.gitignore` content(s) on a new branch off `base` (which stays checked out in main); returns the short commit. */
  function branchWithIgnore(main: string, base: string, branch: string, files: Record<string, string>) {
    git(main, "checkout", "-q", "-b", branch);
    createFileStructure(main, files);
    git(main, "add", "-f", ...Object.keys(files));
    git(main, "commit", "-qm", `${branch} ignore rules`);
    const commit = git(main, "rev-parse", "--short", "HEAD");
    git(main, "checkout", "-q", base);
    return commit;
  }

  it("a branch whose .gitignore re-includes data/ (`!data/`) blocks linking it; checkout + add -A + reset --hard there: main intact", () => {
    const { main, base, create, wtPath } = setup("negbr", linkRules, { ".gitignore": "data/\n" });
    const negCommit = branchWithIgnore(main, base, "neg", { ".gitignore": "data/\n!data/\n" });
    const files = { ...mainFiles, "data/sentinel.txt": "s", "data/sub/s2.txt": "s2" };
    createFileStructure(main, files);
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    expect(fs.existsSync(path.join(wt, "data"))).toBe(false);
    expect(r.out).toContain(`'data' (symlink): commit ${negCommit} has a version of '.gitignore' that can re-include it`);
    git(wt, "checkout", "-q", "neg");
    git(wt, "add", "-A");
    git(wt, "reset", "--hard");
    for (const [f, c] of Object.entries(files)) expect(read(path.join(main, f)), f).toBe(c);
  });

  it("a branch with a whitelist .gitignore (`*`, `!*/`, `!*.json`) blocks linking data; checkout + stash -u there: main intact", () => {
    const { main, base, create, wtPath } = setup("wlbr", linkRules, { ".gitignore": "data/\n" });
    const wlCommit = branchWithIgnore(main, base, "wl", { ".gitignore": "*\n!*/\n!*.json\n" });
    createFileStructure(main, { ...mainFiles, "data/keep.json": "{}" });
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    expect(fs.existsSync(path.join(wt, "data"))).toBe(false);
    expect(r.out).toContain(`'data' (symlink): commit ${wlCommit} has a version of '.gitignore' that can re-include it`);
    git(wt, "checkout", "-q", "wl");
    git(wt, "stash", "-u");
    expect(read(path.join(main, "data/keep.json"))).toBe("{}");
    mainIntact(main);
  });

  it("a whitelist .gitignore that excludes data itself (`*`, `!*.json`) does not block; checkout + stash -u / add -A + reset --hard there: main intact", () => {
    const { main, base, create, wtPath } = setup("wl2br", linkRules, { ".gitignore": "data/\n" });
    branchWithIgnore(main, base, "wl2", { ".gitignore": "*\n!*.json\n" });
    createFileStructure(main, { ...mainFiles, "data/keep.json": "{}" });
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    expect(isLink(path.join(wt, "data"))).toBe(true);
    git(wt, "checkout", "-q", "wl2");
    git(wt, "stash", "-u");
    git(wt, "add", "-A");
    git(wt, "reset", "--hard");
    expect(read(path.join(main, "data/keep.json"))).toBe("{}");
    mainIntact(main);
  });

  it("a commit reachable only from the reflog whose .gitignore re-includes data blocks linking it", () => {
    const { main, create, wtPath } = setup("negreflog", linkRules, { ".gitignore": "data/\n" });
    fs.writeFileSync(path.join(main, ".gitignore"), "data/\n!data\n");
    git(main, "commit", "-qam", "re-include data");
    const sha = git(main, "rev-parse", "HEAD");
    git(main, "reset", "-q", "--hard", "HEAD~1");
    expect(git(main, "branch", "-a", "--contains", sha)).toBe("");
    createFileStructure(main, mainFiles);
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    expect(fs.existsSync(path.join(wtPath("feat"), "data"))).toBe(false);
    expect(r.out).toContain(`'data' (symlink): commit ${sha.slice(0, 7)} has a version of '.gitignore' that can re-include it`);
    mainIntact(main);
  });

  it("negations that cannot match the linked path (`!.env.example`, `!src/keep.txt`) do not block linking data", () => {
    const { main, base, create, wtPath } = setup("negother", linkRules, { ".gitignore": "data/\n.env*\n!.env.example\n" });
    branchWithIgnore(main, base, "other", { ".gitignore": "data/\nsrc/*\n!src/keep.txt\n!/datafile\n" });
    createFileStructure(main, mainFiles);
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    expect(isLink(path.join(wt, "data"))).toBe(true);
    git(wt, "checkout", "-q", "other");
    git(wt, "add", "-A");
    git(wt, "reset", "--hard");
    git(wt, "checkout", "-q", "feat");
    mainIntact(main);
  });

  it("a branch whose .suite/.gitignore re-includes verified/ blocks linking .suite/verified (data is still linked)", () => {
    const { main, base, create, wtPath } = setup("negnested", linkRules, { ".gitignore": "data/\n.suite/verified/\n" });
    const commit = branchWithIgnore(main, base, "nested", { ".suite/.gitignore": "!verified/\n" });
    createFileStructure(main, mainFiles);
    const r = create("feat");
    expect(r.code, r.out).toBe(0);
    const wt = wtPath("feat");
    expect(fs.existsSync(path.join(wt, ".suite/verified"))).toBe(false);
    expect(isLink(path.join(wt, "data"))).toBe(true);
    expect(r.out).toContain(`'.suite/verified' (symlink): commit ${commit} has a version of '.suite/.gitignore' that can re-include it`);
    git(wt, "checkout", "-q", "nested");
    git(wt, "add", "-A");
    git(wt, "reset", "--hard");
    git(wt, "checkout", "-q", "feat");
    mainIntact(main);
  });
});

describe("remove refuses worktrees with initialised submodules unless --force", () => {
  function subSetup(name: string) {
    const s = setup(name, { files: [] });
    const src = path.join(s.root, "subsrc");
    fs.mkdirSync(src);
    git(src, "init", "-q");
    fs.writeFileSync(path.join(src, "s.txt"), "s");
    git(src, "add", "s.txt");
    git(src, "-c", "user.email=t@t.com", "-c", "user.name=t", "commit", "-qm", "s");
    git(s.main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", src, "sub");
    git(s.main, "commit", "-qm", "add sub");
    expect(s.create("feat").code).toBe(0);
    const wt = s.wtPath("feat");
    git(wt, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");
    const sub = path.join(wt, "sub");
    fs.writeFileSync(path.join(sub, "new.txt"), "n");
    git(sub, "add", "new.txt");
    git(sub, "-c", "user.email=t@t.com", "-c", "user.name=t", "commit", "-qm", "sub work");
    const subCommit = git(sub, "rev-parse", "HEAD");
    git(wt, "add", "sub");
    git(wt, "commit", "-qm", "bump sub");
    git(s.main, "merge", "--ff-only", "-q", "feat");
    return { ...s, wt, sub, subCommit };
  }

  it("refuses without --force, names the submodule and says to push; the submodule commit survives", () => {
    const { main, wt, sub, subCommit, registered } = subSetup("subm");
    const r = run(main, "remove", "feat", "--yes");
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toMatch(/submodule/i);
    expect(r.out).toContain("sub");
    expect(r.out).toMatch(/push/i);
    expect(r.out).not.toMatch(/removed successfully/);
    expect(fs.existsSync(wt)).toBe(true);
    expect(registered()).toContain("repo--feat");
    expect(() => git(sub, "cat-file", "-e", subCommit)).not.toThrow();
  });

  it("--force removes it", () => {
    const { main, wt, registered } = subSetup("submf");
    const r = run(main, "remove", "feat", "--force");
    expect(r.code, r.out).toBe(0);
    expect(fs.existsSync(wt)).toBe(false);
    expect(registered()).not.toContain("repo--feat");
  });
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

describe("remove --force only resumes its own interrupted removal", () => {
  const MARKER = "gitwt-removing";
  const adminOf = (main: string, name: string) => path.join(main, ".git", "worktrees", name);

  it("an unrelated directory at a stale path survives remove --force", () => {
    const { main, create, wtPath } = setup("prec", { files: [] });
    expect(create("feat").code).toBe(0);
    const wt = wtPath("feat");
    fs.rmSync(wt, { recursive: true, force: true });
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, "precious.txt"), "keep");
    for (const flags of [["--yes"], ["--force"]]) {
      const r = run(main, "remove", "feat", ...flags);
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toMatch(/not recognisably/i);
      expect(r.out).toMatch(/git worktree prune/);
    }
    expect(read(path.join(wt, "precious.txt"))).toBe("keep");
  });

  it("a .git-less directory WITH this entry's marker is finished by --force; --yes names that command", () => {
    const { main, create, wtPath, registered } = setup("resume", { files: [] });
    expect(create("feat").code).toBe(0);
    const wt = wtPath("feat");
    fs.rmSync(path.join(wt, ".git"));
    fs.writeFileSync(path.join(adminOf(main, "repo--feat"), MARKER), wt);
    const y = run(main, "remove", "feat", "--yes");
    expect(y.code).not.toBe(0);
    expect(y.out).toContain("git-wt remove feat --force");
    expect(fs.existsSync(path.join(wt, "README.md"))).toBe(true);
    const f = run(main, "remove", "feat", "--force");
    expect(f.code, f.out).toBe(0);
    expect(fs.existsSync(wt)).toBe(false);
    expect(registered()).not.toContain("repo--feat");
  });

  it("a marker on an intact worktree (.git readable) is ignored and cleared: the normal checks run", () => {
    const { main, create, wtPath, registered } = setup("resume2", { files: [] }, { "a.txt": "a", "b.txt": "b" });
    expect(create("feat").code).toBe(0);
    const wt = wtPath("feat");
    const marker = path.join(adminOf(main, "repo--feat"), MARKER);
    fs.rmSync(path.join(wt, "a.txt"));
    fs.writeFileSync(path.join(wt, "uncommitted.txt"), "new work");
    fs.writeFileSync(marker, wt);
    const y = run(main, "remove", "feat", "--yes");
    expect(y.code).not.toBe(0);
    expect(y.out).toContain("uncommitted.txt");
    expect(y.out).toContain("a.txt");
    expect(y.out).not.toMatch(/interrupted/i);
    expect(read(path.join(wt, "uncommitted.txt"))).toBe("new work");
    expect(fs.existsSync(marker)).toBe(false);
    // --force means what it always means
    const f = run(main, "remove", "feat", "--force");
    expect(f.code, f.out).toBe(0);
    expect(fs.existsSync(wt)).toBe(false);
    expect(registered()).not.toContain("repo--feat");
  });

  it("a stale marker cleared on an intact worktree cannot later bless a .git-less directory there", () => {
    const { main, create, wtPath } = setup("stale", { files: [] });
    expect(create("feat").code).toBe(0);
    const wt = wtPath("feat");
    fs.writeFileSync(path.join(wt, "dirty.txt"), "x");
    fs.writeFileSync(path.join(adminOf(main, "repo--feat"), MARKER), wt);
    expect(run(main, "remove", "feat", "--yes").code).not.toBe(0);
    fs.rmSync(path.join(wt, ".git"));
    const f = run(main, "remove", "feat", "--force");
    expect(f.code, f.out).not.toBe(0);
    expect(f.out).toMatch(/not recognisably/i);
    expect(read(path.join(wt, "dirty.txt"))).toBe("x");
  });

  it.runIf(process.platform === "win32")(
    "after an EBUSY failure that left .git intact, new uncommitted work is refused, not discarded",
    async () => {
      const { main, create, wtPath, registered } = setup("busy", { files: [] }, { ".gitignore": "node_modules/\n" });
      expect(create("feat").code).toBe(0);
      const wt = wtPath("feat");
      const held = path.join(wt, "node_modules", "x");
      fs.mkdirSync(held, { recursive: true });
      const holder = spawn("node", ["-e", "setTimeout(() => {}, 60000)"], { cwd: held, stdio: "ignore" });
      await new Promise((r) => holder.once("spawn", r));
      let first: { code: number | null; out: string };
      try {
        first = run(main, "remove", "feat", "--yes");
      } finally {
        holder.kill();
        await new Promise((r) => holder.once("exit", r));
      }
      expect(first.code, first.out).not.toBe(0);
      expect(first.out).toMatch(/EBUSY|EPERM/);
      expect(first.out).not.toMatch(/Re-running is safe/i);
      expect(first.out).toMatch(/--force discards/);
      expect(fs.existsSync(path.join(wt, ".git"))).toBe(true);

      fs.writeFileSync(path.join(wt, "uncommitted.txt"), "new work");
      const y = run(main, "remove", "feat", "--yes");
      expect(y.code, y.out).not.toBe(0);
      expect(y.out).toContain("uncommitted.txt");
      expect(read(path.join(wt, "uncommitted.txt"))).toBe("new work");

      const f = run(main, "remove", "feat", "--force");
      expect(f.code, f.out).toBe(0);
      expect(fs.existsSync(wt)).toBe(false);
      expect(registered()).not.toContain("repo--feat");
    },
  );

  it("a successful remove leaves no marker behind and a refused one writes none", () => {
    const { main, create, wtPath } = setup("nomark", { files: [] });
    expect(create("feat").code).toBe(0);
    fs.writeFileSync(path.join(wtPath("feat"), "dirty.txt"), "x");
    expect(run(main, "remove", "feat", "--yes").code).not.toBe(0);
    expect(fs.existsSync(path.join(adminOf(main, "repo--feat"), MARKER))).toBe(false);
  });
});
