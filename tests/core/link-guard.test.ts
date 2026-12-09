import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createTempDir, createFileStructure, type TempDirContext } from "../helpers/mock-fs.js";
import { linkAtOrAbove, safeSymlink, UnsafeWriteError } from "../../src/platform/fs.js";
import { applyFileRules, isPatternSafe } from "../../src/core/files.js";
import { findEnvFiles } from "../../src/core/ports.js";

const linkType = process.platform === "win32" ? "junction" : "dir";

/** lstat that reports the given absolute paths as symlinks and defers to fs for the rest. */
const fakeLstat = (links: string[]) => (p: string) => {
  if (links.includes(path.resolve(p))) return { isSymbolicLink: () => true };
  return fs.lstatSync(p);
};

describe("linkAtOrAbove", () => {
  let ctx: TempDirContext;
  beforeEach(() => (ctx = createTempDir("guard-")));
  afterEach(() => ctx.cleanup());

  it("finds a junction at any depth below the root, and the target itself", () => {
    const outside = path.join(ctx.root, "outside");
    const wt = path.join(ctx.root, "wt");
    createFileStructure(outside, { "web/.env": "x" });
    fs.mkdirSync(wt);
    fs.symlinkSync(outside, path.join(wt, "apps"), linkType);
    expect(linkAtOrAbove(wt, path.join(wt, "apps/web/.env"))).toBe(path.join(wt, "apps"));
    expect(linkAtOrAbove(wt, "apps/web")).toBe(path.join(wt, "apps"));
    expect(linkAtOrAbove(wt, "apps")).toBe(path.join(wt, "apps"));
    expect(linkAtOrAbove(wt, "other/x")).toBeNull();
    expect(linkAtOrAbove(wt, wt)).toBeNull();
  });

  it("treats a path outside the root as unsafe and reports file symlinks via the injected lstat", () => {
    const wt = path.join(ctx.root, "wt");
    createFileStructure(wt, { ".env": "PORT=1\n" });
    expect(linkAtOrAbove(wt, path.join(ctx.root, "elsewhere"))).toBe(path.join(ctx.root, "elsewhere"));
    expect(linkAtOrAbove(wt, ".env", fakeLstat([path.join(wt, ".env")]))).toBe(path.join(wt, ".env"));
  });
});

describe("findEnvFiles skips anything reached through a link", () => {
  let ctx: TempDirContext;
  beforeEach(() => (ctx = createTempDir("envs-")));
  afterEach(() => {
    vi.restoreAllMocks();
    ctx.cleanup();
  });

  it("skips a .env that is itself a file symlink (mocked lstat) and keeps the others", () => {
    createFileStructure(ctx.root, { ".env": "PORT=1\n", "apps/web/.env": "PORT=2\n", "apps/api/.env.local": "PORT=3\n" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const files = findEnvFiles(ctx.root, fakeLstat([path.join(ctx.root, "apps/web/.env")]));
    expect(files.sort()).toEqual([path.join(ctx.root, ".env"), path.join(ctx.root, "apps/api/.env.local")].sort());
    expect(log.mock.calls.flat().join("\n")).toMatch(/Skipping apps\/web\/\.env/);
  });

  it("does not list through a linked apps dir or a linked apps/<x> (real junctions)", () => {
    const main = path.join(ctx.root, "main");
    const wt = path.join(ctx.root, "wt");
    createFileStructure(main, { "apps/web/.env": "PORT=2\n", "api/.env": "PORT=3\n" });
    createFileStructure(wt, { ".env": "PORT=1\n", "apps/own/.env": "PORT=4\n" });
    fs.symlinkSync(path.join(main, "api"), path.join(wt, "apps/api"), linkType);
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(findEnvFiles(wt).sort()).toEqual([path.join(wt, ".env"), path.join(wt, "apps/own/.env")].sort());
    fs.rmSync(path.join(wt, "apps"), { recursive: true });
    fs.symlinkSync(path.join(main, "apps"), path.join(wt, "apps"), linkType);
    expect(findEnvFiles(wt)).toEqual([path.join(wt, ".env")]);
  });
});

describe("create-time writes stay inside the worktree", () => {
  let ctx: TempDirContext;
  let main: string;
  let wt: string;
  beforeEach(() => {
    ctx = createTempDir("writes-");
    main = path.join(ctx.root, "main");
    wt = path.join(ctx.root, "wt");
    fs.mkdirSync(wt);
    // a repository of its own: file rules only act where git confirms nothing is tracked
    execFileSync("git", ["init", "-q", wt]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    ctx.cleanup();
  });

  it("isPatternSafe rejects the root, traversal and absolute patterns", () => {
    for (const p of [".", "./", "x/..", "..", "../x", "a/../..", "/etc", "C:/x", "C:x", "\\\\server\\share", ""]) {
      expect(isPatternSafe(p), p).toBe(false);
    }
    for (const p of [".env", "apps/*/.env*", ".suite/verified", "..data", ".gitignore", ".github", ".git-wt.json"]) {
      expect(isPatternSafe(p), p).toBe(true);
    }
  });

  it("isPatternSafe rejects any pattern with a .git component (any case)", () => {
    const bad = [".git", ".git/", ".git/hooks", "x/.git", "x/.GIT/config", "a/../.git", ".Git"];
    if (process.platform === "win32") bad.push(".git.", ".git ", "x\\.git");
    for (const p of bad) expect(isPatternSafe(p), p).toBe(false);
  });

  it("safeSymlink refuses a destination below a link and never removes through it", () => {
    createFileStructure(main, { "suite/verified/v.txt": "v" });
    fs.symlinkSync(path.join(main, "suite"), path.join(wt, "suite"), linkType);
    expect(() => safeSymlink(path.join(main, "suite/verified"), path.join(wt, "suite/verified"), wt)).toThrow(
      UnsafeWriteError,
    );
    expect(fs.readFileSync(path.join(main, "suite/verified/v.txt"), "utf-8")).toBe("v");
    expect(() => safeSymlink(main, wt, wt)).toThrow(UnsafeWriteError);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it("a copy rule replaces a link AT the destination instead of writing through it", () => {
    createFileStructure(main, { "cfg/a.txt": "main-a" });
    const elsewhere = path.join(ctx.root, "elsewhere");
    createFileStructure(elsewhere, { "a.txt": "elsewhere-a" });
    fs.symlinkSync(elsewhere, path.join(wt, "cfg"), linkType);
    applyFileRules([{ pattern: "cfg", strategy: "copy" }], main, wt);
    expect(fs.lstatSync(path.join(wt, "cfg")).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(wt, "cfg/a.txt"), "utf-8")).toBe("main-a");
    expect(fs.readFileSync(path.join(elsewhere, "a.txt"), "utf-8")).toBe("elsewhere-a");
  });

  it("a directory copy over an existing tree that contains links is skipped", () => {
    createFileStructure(main, { "apps/web/data/d.txt": "main-d" });
    const other = path.join(ctx.root, "other");
    createFileStructure(other, { "d.txt": "other-d" });
    fs.mkdirSync(path.join(wt, "apps/web"), { recursive: true });
    fs.symlinkSync(other, path.join(wt, "apps/web/data"), linkType);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    applyFileRules([{ pattern: "apps", strategy: "copy" }], main, wt);
    expect(fs.readFileSync(path.join(other, "d.txt"), "utf-8")).toBe("other-d");
    expect(warn.mock.calls.flat().join("\n")).toMatch(/contains links/);
  });
});
