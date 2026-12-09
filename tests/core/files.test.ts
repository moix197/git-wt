import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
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

    it("rejects the repo root itself (a rule for it would replace the whole checkout)", () => {
      expect(isPathSafe(ctx.root, ctx.root)).toBe(false);
      expect(isPathSafe(path.join(ctx.root, "x", ".."), ctx.root)).toBe(false);
    });

    it("does not mistake a name starting with '..' for traversal", () => {
      expect(isPathSafe(path.join(ctx.root, "..data"), ctx.root)).toBe(true);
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
    /** A fresh repository: file rules only act in a directory git confirms nothing is tracked in. */
    const gitDir = (dir: string) => {
      fs.mkdirSync(dir);
      execFileSync("git", ["init", "-q", dir]);
      return dir;
    };

    it("skips every rule when git cannot check the destination (not a repository of its own)", () => {
      createFileStructure(ctx.root, { ".env": "PORT=3000" });
      const dest = path.join(ctx.root, "worktree");
      fs.mkdirSync(dest);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      applyFileRules([{ pattern: ".env", strategy: "copy" }], ctx.root, dest);
      expect(fs.existsSync(path.join(dest, ".env"))).toBe(false);
      expect(warn.mock.calls.join("\n")).toMatch(/could not check with git/);
      warn.mockRestore();
    });

    it("copies files with copy strategy", () => {
      createFileStructure(ctx.root, { ".env": "PORT=3000\nDB=postgres" });
      const dest = gitDir(path.join(ctx.root, "worktree"));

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

      // Linked only if the main checkout (here ctx.root) ignores it.
      execFileSync("git", ["init", "-q", ctx.root]);
      fs.writeFileSync(path.join(ctx.root, ".gitignore"), ".vscode/\n");
      const dest = gitDir(path.join(ctx.root, "worktree"));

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
      const dest = gitDir(path.join(ctx.root, "worktree"));

      applyFileRules(
        [{ pattern: "apps/web/.env", strategy: "copy" }],
        ctx.root,
        dest,
      );

      expect(fs.existsSync(path.join(dest, "apps", "web", ".env"))).toBe(true);
    });
  });
});

import { ancestorTrackedAsNonDir, ensureLinkIgnored, escapeIgnorePattern, gitignoreReincludes, trackedInHistory } from "../../src/core/files.js";

describe("escapeIgnorePattern", () => {
  it("escapes comment/negation markers, glob characters, spaces and backslashes", () => {
    expect(escapeIgnorePattern("data")).toBe("data");
    expect(escapeIgnorePattern(".suite/verified")).toBe(".suite/verified");
    expect(escapeIgnorePattern("#a")).toBe("\\#a");
    expect(escapeIgnorePattern("!a")).toBe("\\!a");
    expect(escapeIgnorePattern("a*b?c[d]")).toBe("a\\*b\\?c\\[d\\]");
    expect(escapeIgnorePattern("my dir ")).toBe("my\\ dir\\ ");
    expect(escapeIgnorePattern("a\\b")).toBe("a\\\\b");
  });
});
import { createMockGitRepo } from "../helpers/mock-git.js";

describe("core/files directory symlink rules (real git)", () => {
  let repo: ReturnType<typeof createMockGitRepo>;
  let wt: string;
  const status = () =>
    execFileSync("git", ["-C", wt, "status", "--porcelain", "-uall"], { encoding: "utf-8" }).trim();
  const excludePath = () => path.join(repo.repoRoot, ".git/info/exclude");
  const readExclude = () => (fs.existsSync(excludePath()) ? fs.readFileSync(excludePath(), "utf-8") : "");

  beforeEach(() => {
    repo = createMockGitRepo("files-link-");
    wt = path.join(repo.root, "..", path.basename(repo.root) + "--wt");
  });
  afterEach(() => {
    try { repo.git("worktree", "remove", "--force", wt); } catch { /* ignore */ }
    fs.rmSync(wt, { recursive: true, force: true });
    repo.cleanup();
  });

  it("links nested gitignored dirs (creating parents); a path that is not ignored is neither linked nor excluded", () => {
    createFileStructure(repo.repoRoot, { ".gitignore": ".suite/verified/\ndata/\n" });
    repo.git("add", ".");
    repo.git("commit", "-m", "ignore");
    createFileStructure(repo.repoRoot, {
      ".suite/verified/v.txt": "v",
      "data/d.txt": "d",
      "shared/s.txt": "not-ignored",
    });
    const before = readExclude();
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
    for (const rel of [".suite/verified", "data"]) {
      expect(fs.lstatSync(path.join(wt, rel)).isSymbolicLink()).toBe(true);
    }
    expect(fs.readFileSync(path.join(wt, "data/d.txt"), "utf-8")).toBe("d");
    // Each created link gets its exact exclude line (ignored on other branches too).
    const sep = before === "" || before.endsWith("\n") ? "" : "\n";
    const after = `${before}${sep}/.suite/verified\n/data\n`;
    expect(readExclude()).toBe(after);
    // `shared` is not ignored: git in the worktree would act on main's files through
    // a link, so none is created; and no exclude line is written for it, so
    // `shared/` work in main and other worktrees stays visible.
    expect(fs.existsSync(path.join(wt, "shared"))).toBe(false);
    expect(() => ensureLinkIgnored(repo.repoRoot, wt, "shared")).toThrow(/does not|did not confirm/);
    expect(readExclude()).toBe(after);
    expect(repo.git("status", "--porcelain", "-uall")).toContain("shared/s.txt");
    // ignored dirs never show up, linked or not
    expect(status()).not.toMatch(/data|\.suite/);
  });

  it("trackedInHistory finds a file at the path, files under it (any case, any ref, merged-away side branches) and nothing for a never-tracked path", () => {
    repo.git("commit", "--allow-empty", "-m", "base");
    repo.git("checkout", "-q", "-b", "side");
    createFileStructure(repo.repoRoot, { "data/sub/x.txt": "x", "file": "f" });
    repo.git("add", "-A");
    repo.git("commit", "-qm", "side adds");
    repo.git("rm", "-rq", "data", "file");
    repo.git("commit", "-qm", "side removes");
    repo.git("checkout", "-q", "-");
    repo.git("merge", "-q", "--no-ff", "-m", "merge", "side");
    repo.git("branch", "-qD", "side");
    repo.git("worktree", "add", wt, "-b", "feat");
    for (const rel of ["data", "data/sub", "data/sub/x.txt", "file"]) {
      expect(trackedInHistory(wt, rel), rel).toMatch(/^[0-9a-f]{40}$/);
    }
    if (process.platform === "win32") expect(trackedInHistory(wt, "DATA")).toMatch(/^[0-9a-f]{40}$/);
    for (const rel of ["nothere", "dat", "data/sub/x", "fil"]) expect(trackedInHistory(wt, rel), rel).toBe("");
    expect(trackedInHistory(path.join(wt, ".."), "data")).toBeUndefined();
  });

  it("trackedInHistory also finds commits reachable only from reflogs: a reset-away commit, stash@{1}, another worktree's HEAD reflog", () => {
    repo.git("commit", "--allow-empty", "-m", "base");
    createFileStructure(repo.repoRoot, { "gone/x.txt": "x" });
    repo.git("add", "gone");
    repo.git("commit", "-qm", "gone");
    repo.git("reset", "-q", "--hard", "HEAD~1");
    createFileStructure(repo.repoRoot, { "stashed/s.txt": "s" });
    repo.git("add", "stashed");
    repo.git("stash", "-q");
    repo.git("commit", "--allow-empty", "-qm", "between");
    fs.writeFileSync(path.join(repo.repoRoot, "README.md"), "changed\n");
    repo.git("stash", "-q");
    repo.git("worktree", "add", wt, "-b", "feat");
    createFileStructure(wt, { "wtonly/w.txt": "w" });
    execFileSync("git", ["-C", wt, "add", "wtonly"]);
    execFileSync("git", ["-C", wt, "commit", "-qm", "wtonly"]);
    execFileSync("git", ["-C", wt, "reset", "-q", "--hard", "HEAD~1"]);
    for (const rel of ["gone", "stashed", "wtonly"]) {
      expect(trackedInHistory(repo.repoRoot, rel), rel).toMatch(/^[0-9a-f]{40}$/);
      expect(trackedInHistory(wt, rel), rel).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  it("ancestorTrackedAsNonDir finds a parent tracked as a file, symlink or gitlink (any case, any ref), not one that is an ordinary directory", () => {
    repo.git("commit", "--allow-empty", "-m", "base");
    const base = repo.git("rev-parse", "HEAD").trim();
    const onBranch = (name: string, mode: string, p: string, content: string) => {
      const blob = execFileSync("git", ["-C", repo.repoRoot, "hash-object", "-w", "--stdin"], { input: content, encoding: "utf-8" }).trim();
      const oid = mode === "160000" ? base : blob;
      repo.git("read-tree", base);
      repo.git("update-index", "--add", "--cacheinfo", `${mode},${oid},${p}`);
      const tree = repo.git("write-tree").trim();
      const c = execFileSync("git", ["-C", repo.repoRoot, "commit-tree", tree, "-p", base, "-m", name], { encoding: "utf-8" }).trim();
      repo.git("branch", "-f", name, c);
      repo.git("read-tree", base);
      return c;
    };
    const file = onBranch("asfile", "100644", "a/b", "f");
    const link = onBranch("aslink", "120000", "l", "target");
    const sub = onBranch("assub", "160000", "s/t", "");
    const upper = onBranch("asupper", "100644", "U[1]", "f");
    onBranch("asdir", "100644", "d/x/deep.txt", "x");
    onBranch("asdir2", "100644", "a/b/c/other.txt", "o");
    onBranch("asdir3", "100644", "B[1]/x.txt", "x");
    repo.git("worktree", "add", wt, "-b", "feat", base);

    expect(ancestorTrackedAsNonDir(wt, "a/b/c/verified")).toEqual({ ancestor: "a/b", commit: file });
    expect(ancestorTrackedAsNonDir(wt, "l/verified")).toEqual({ ancestor: "l", commit: link });
    expect(ancestorTrackedAsNonDir(wt, "s/t/verified")).toEqual({ ancestor: "s/t", commit: sub });
    expect(ancestorTrackedAsNonDir(wt, "U[1]/v")).toEqual({ ancestor: "U[1]", commit: upper });
    if (process.platform === "win32") expect(ancestorTrackedAsNonDir(wt, "u[1]/v")).toEqual({ ancestor: "u[1]", commit: upper });
    // glob characters are escaped in the exclude: a directory named `B[1]` (whose
    // unescaped `B[1]/**` would match `B1/...` instead) is still a directory
    expect(ancestorTrackedAsNonDir(wt, "B[1]/v")).toBeNull();
    // ordinary directories with tracked files below them do not count, at any depth
    expect(ancestorTrackedAsNonDir(wt, "d/x/verified")).toBeNull();
    expect(ancestorTrackedAsNonDir(wt, "a/b/c/d/verified")).toEqual({ ancestor: "a/b", commit: file });
    expect(ancestorTrackedAsNonDir(wt, "top")).toBeNull();
    expect(ancestorTrackedAsNonDir(path.join(wt, ".."), "a/b/c")).toBeUndefined();
  });

  it("gitignoreReincludes: only a .gitignore version whose negation can re-include the path itself blocks (any ref, reflog, stash -u, tag, merge, case)", () => {
    repo.git("commit", "--allow-empty", "-m", "base");
    const base = repo.git("rev-parse", "HEAD").trim();
    /** A commit off base with `files` (path -> content) added, kept by `ref` (or by nothing but the object store when ref is ""). */
    const commitWith = (ref: string, files: Record<string, string | Buffer>) => {
      repo.git("read-tree", base);
      for (const [p, content] of Object.entries(files)) {
        const blob = execFileSync("git", ["-C", repo.repoRoot, "hash-object", "-w", "--stdin"], { input: content, encoding: "utf-8" }).trim();
        repo.git("update-index", "--add", "--cacheinfo", `100644,${blob},${p}`);
      }
      const tree = repo.git("write-tree").trim();
      const c = execFileSync("git", ["-C", repo.repoRoot, "commit-tree", tree, "-p", base, "-m", ref || "x"], { encoding: "utf-8" }).trim();
      repo.git("read-tree", base);
      if (ref) repo.git("update-ref", ref, c);
      return c;
    };
    repo.git("worktree", "add", wt, "-b", "feat", base);
    const check = (rel: string) => gitignoreReincludes(wt, rel);

    // Harmless versions: no `!`, negations that cannot match data or .suite/verified, escaped or space-prefixed `!`, a
    // whitelist that excludes data itself, `!` only under data (data stays excluded), a `!` in a comment.
    commitWith("refs/heads/h1", { ".gitignore": "data/\n.env*\n!.env.example\nsrc/*\n!src/keep.txt\n" });
    commitWith("refs/heads/h2", { ".gitignore": "\\!data\n !data\n# keep data!\n" });
    commitWith("refs/heads/h3", { ".gitignore": "*\n!*.json\n!/data/x.json\n" });
    commitWith("refs/heads/h4", { ".suite/.gitignore": "!other/\n", "data2/.gitignore": "!x\n" });
    commitWith("refs/heads/h5", { ".gitignore": "!/datafile\n!/.suite/verified2\n!data/sub/\n" });
    expect(check("data")).toBeNull();
    expect(check(".suite/verified")).toBeNull();
    expect(check("nothing/here/at/all")).toBeNull();

    // Each of these alone blocks.
    const blocking: [string, Record<string, string | Buffer>, string, string][] = [
      ["refs/heads/neg", { ".gitignore": "data/\n!data/\n" }, "data", ".gitignore"],
      ["refs/heads/wl", { ".gitignore": "*\n!*/\n!*.json\n" }, "data", ".gitignore"],
      ["refs/tags/t", { ".gitignore": "!data\n" }, "data", ".gitignore"],
      ["refs/heads/bom", { ".gitignore": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("!data\r\n")]) }, "data", ".gitignore"],
      ["refs/heads/glob", { ".gitignore": "!**/d*a\n" }, "data", ".gitignore"],
      // An ancestor excluded by the same file does not hide the negation: in a commit that also has `!b/` in
      // a/.gitignore, a/b is re-included and the root's `!a/b/c/` re-includes a/b/c. (Conservative at depth 2.)
      ["refs/heads/shield3", { ".gitignore": "a/b/\n!a/b/c/\n" }, "a/b/c", ".gitignore"],
      ["refs/heads/shield", { ".gitignore": ".suite/\n!.suite/verified/\n" }, ".suite/verified", ".gitignore"],
      ["refs/heads/nested", { ".suite/.gitignore": "!verified\n" }, ".suite/verified", ".suite/.gitignore"],
    ];
    if (process.platform === "win32" || process.platform === "darwin") {
      blocking.push(["refs/heads/upper", { ".SUITE/.GITIGNORE": "!Verified/\n" }, ".suite/verified", ".suite/.gitignore"]);
    }
    for (const [ref, files, rel, gitignore] of blocking) {
      const c = commitWith(ref, files);
      expect(check(rel), ref).toEqual({ gitignore, commit: c });
      repo.git("update-ref", "-d", ref);
      expect(check(rel), `${ref} deleted`).toBeNull();
    }

    // Only in a reflog: a commit reset away, an untracked .gitignore in a `stash -u`, a merge resolution.
    createFileStructure(wt, { ".gitignore": "!data/\n" });
    execFileSync("git", ["-C", wt, "add", ".gitignore"]);
    execFileSync("git", ["-C", wt, "commit", "-qm", "neg"]);
    const reset = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf-8" }).trim();
    execFileSync("git", ["-C", wt, "reset", "-q", "--hard", "HEAD~1"]);
    expect(check("data")).toEqual({ gitignore: ".gitignore", commit: reset });
    execFileSync("git", ["-C", wt, "reflog", "expire", "--expire=now", "--all"]);
    expect(check("data")).toBeNull();

    createFileStructure(wt, { ".gitignore": "!data\n" });
    execFileSync("git", ["-C", wt, "stash", "-u", "-q"]);
    expect(check("data")).toMatchObject({ gitignore: ".gitignore" });
    execFileSync("git", ["-C", wt, "stash", "drop", "-q"]);
    expect(check("data")).toBeNull();

    const x1 = commitWith("", { ".gitignore": "one\n" });
    const x2 = commitWith("", { ".gitignore": "two\n" });
    const evil = execFileSync("git", ["-C", repo.repoRoot, "hash-object", "-w", "--stdin"], { input: "!data\n", encoding: "utf-8" }).trim();
    repo.git("read-tree", base);
    repo.git("update-index", "--add", "--cacheinfo", `100644,${evil},.gitignore`);
    const mtree = repo.git("write-tree").trim();
    repo.git("read-tree", base);
    const merge = execFileSync("git", ["-C", repo.repoRoot, "commit-tree", mtree, "-p", x1, "-p", x2, "-m", "evil merge"], { encoding: "utf-8" }).trim();
    repo.git("update-ref", "refs/heads/merged", merge);
    expect(check("data")).toEqual({ gitignore: ".gitignore", commit: merge });

    expect(check(".suite/verified")).toBeNull();
    expect(gitignoreReincludes(path.join(wt, ".."), "data")).toBeUndefined();
  });

  it("a link whose exclude update throws is removed again (unlink only) and the rule is skipped with a warning", () => {
    repo.git("commit", "--allow-empty", "-m", "base");
    createFileStructure(repo.repoRoot, { ".gitignore": "data/\n", "data/d.txt": "d" });
    repo.git("worktree", "add", wt, "-b", "feat");
    const real = fs.renameSync;
    const renames = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (path.resolve(String(to)) === path.resolve(excludePath())) {
        throw Object.assign(new Error("EIO: forced exclude failure"), { code: "EIO" });
      }
      return real(from, to);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let warned = "";
    try {
      expect(() => applyFileRules([{ pattern: "data", strategy: "symlink" }], repo.repoRoot, wt)).not.toThrow();
      warned = warn.mock.calls.join("\n");
    } finally {
      renames.mockRestore();
      warn.mockRestore();
    }
    expect(warned).toMatch(/'data' \(symlink\): could not make the link ignored in the worktree \(EIO: forced exclude failure\)/);
    expect(fs.existsSync(path.join(wt, "data"))).toBe(false);
    expect(fs.readFileSync(path.join(repo.repoRoot, "data/d.txt"), "utf-8")).toBe("d");
    expect(readExclude()).not.toMatch(/\/data/);
  });

  it("falls back to an escaped, idempotent, CRLF-tolerant exclude entry only when ignored in main", () => {
    const odd = "#odd !dir [1]";
    // The worktree's committed .gitignore does not know the dir; main's working copy does.
    repo.git("commit", "--allow-empty", "-m", "base");
    repo.git("worktree", "add", wt, "-b", "feat");
    createFileStructure(repo.repoRoot, { ".gitignore": "*odd*\n", [`${odd}/x.txt`]: "x" });
    expect(() => repo.git("check-ignore", "-q", "--", odd)).not.toThrow();
    fs.symlinkSync(
      path.join(repo.repoRoot, odd),
      path.join(wt, odd),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(status()).toContain("odd");

    fs.mkdirSync(path.dirname(excludePath()), { recursive: true });
    fs.writeFileSync(excludePath(), "# existing\r\n*.tmp\r\n");
    expect(ensureLinkIgnored(repo.repoRoot, wt, odd)).toBe(true);
    const ex = readExclude();
    expect(ex.startsWith("# existing\r\n*.tmp\r\n")).toBe(true);
    expect(ex).toContain("/\\#odd\\ \\!dir\\ \\[1\\]\n");
    expect(status()).toBe("");
    // a sibling with a similar name is NOT hidden by the escaped pattern
    fs.mkdirSync(path.join(wt, "#odd !dir [1]x"));
    fs.writeFileSync(path.join(wt, "#odd !dir [1]x", "keep.txt"), "k");
    expect(status()).toContain("[1]x/keep.txt");

    // idempotent, also when the existing entry ends in CRLF
    expect(ensureLinkIgnored(repo.repoRoot, wt, odd)).toBe(false);
    fs.writeFileSync(excludePath(), ex.replace(/\n/g, "\r\n").replace(/\r\r\n/g, "\r\n"));
    const crlf = readExclude();
    expect(ensureLinkIgnored(repo.repoRoot, wt, odd)).toBe(false);
    expect(readExclude()).toBe(crlf);
  });

  it("updates the shared exclude file under its lock, writing a temp file then renaming it", () => {
    repo.git("commit", "--allow-empty", "-m", "base");
    repo.git("worktree", "add", wt, "-b", "feat");
    createFileStructure(repo.repoRoot, { ".gitignore": "data/\n", "data/x.txt": "x" });
    fs.symlinkSync(path.join(repo.repoRoot, "data"), path.join(wt, "data"), process.platform === "win32" ? "junction" : "dir");
    expect(status()).toContain("data");
    fs.mkdirSync(path.dirname(excludePath()), { recursive: true });
    fs.writeFileSync(excludePath(), "# user line\n*.tmp\n");

    // Another process holds the lock in the middle of its own read-modify-write:
    // it read the file, and writes its snapshot plus one line before releasing.
    const lock = `${excludePath()}.lock`;
    const child = spawn(
      process.execPath,
      [
        "-e",
        "const fs=require('fs');const [ex,lock]=process.argv.slice(1);const snap=fs.readFileSync(ex,'utf-8');" +
          "fs.writeFileSync(lock,'other');setTimeout(()=>{fs.writeFileSync(ex,snap+'/other-line\\n');fs.unlinkSync(lock);},800);",
        excludePath(),
        lock,
      ],
      { stdio: "ignore" },
    );
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(lock) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    expect(fs.existsSync(lock)).toBe(true);

    const writes = vi.spyOn(fs, "writeFileSync");
    const renames = vi.spyOn(fs, "renameSync");
    try {
      expect(ensureLinkIgnored(repo.repoRoot, wt, "data")).toBe(true);
    } finally {
      child.kill();
    }
    const ex = readExclude();
    expect(ex).toBe("# user line\n*.tmp\n/other-line\n/data\n");
    expect(writes.mock.calls.some(([f]) => path.resolve(String(f)) === path.resolve(excludePath()))).toBe(false);
    expect(renames.mock.calls.some(([, to]) => path.resolve(String(to)) === path.resolve(excludePath()))).toBe(true);
    expect(fs.readdirSync(path.dirname(excludePath()))).toEqual(["exclude"]);
    writes.mockRestore();
    renames.mockRestore();
  });
});
