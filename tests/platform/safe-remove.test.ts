import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createTempDir, createFileStructure, type TempDirContext } from "../helpers/mock-fs.js";
import { safeRemoveDir, findNodeModules } from "../../src/platform/fs.js";

const LINK = process.platform === "win32" ? "junction" : "dir";
const sha = (f: string) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");

describe("platform/fs safeRemoveDir (junction safety, real filesystem)", () => {
  let ctx: TempDirContext;
  let outside: string;
  let wt: string;
  let before: string;

  beforeEach(() => {
    ctx = createTempDir("safe-remove-");
    outside = path.join(ctx.root, "outside");
    wt = path.join(ctx.root, "wt");
    createFileStructure(outside, { "keep.txt": "precious", "sub/deep.txt": "deep" });
    createFileStructure(wt, { "src/a.ts": "a", "node_modules/pkg/index.js": "x" });
    before = sha(path.join(outside, "keep.txt"));
  });

  afterEach(() => ctx.cleanup());

  function targetIntact() {
    expect(sha(path.join(outside, "keep.txt"))).toBe(before);
    expect(fs.readFileSync(path.join(outside, "sub/deep.txt"), "utf-8")).toBe("deep");
  }

  it("raw fs.rmSync does not follow junctions (documents Node behaviour on this platform)", () => {
    fs.symlinkSync(outside, path.join(wt, "node_modules/pkg/link"), LINK);
    fs.rmSync(path.join(wt, "node_modules"), { recursive: true, force: true });
    expect(fs.existsSync(path.join(wt, "node_modules"))).toBe(false);
    targetIntact();
  });

  it("junction inside node_modules pointing outside: target survives", () => {
    fs.symlinkSync(outside, path.join(wt, "node_modules/pkg/link"), LINK);
    safeRemoveDir(wt);
    expect(fs.existsSync(wt)).toBe(false);
    targetIntact();
  });

  it("node_modules that is itself a junction: link removed, target untouched", () => {
    fs.rmSync(path.join(wt, "node_modules"), { recursive: true });
    fs.symlinkSync(outside, path.join(wt, "node_modules"), LINK);
    safeRemoveDir(wt);
    expect(fs.existsSync(wt)).toBe(false);
    targetIntact();
  });

  it("top-level shared junction (data): link removed, target untouched", () => {
    fs.symlinkSync(outside, path.join(wt, "data"), LINK);
    safeRemoveDir(wt);
    expect(fs.existsSync(wt)).toBe(false);
    targetIntact();
  });

  it("nested junction (.suite/verified) and nested workspace node_modules", () => {
    fs.mkdirSync(path.join(wt, ".suite"));
    fs.symlinkSync(outside, path.join(wt, ".suite/verified"), LINK);
    createFileStructure(wt, { "packages/ui/node_modules/dep/i.js": "y" });
    fs.symlinkSync(outside, path.join(wt, "packages/ui/node_modules/dep/ext"), LINK);
    expect(findNodeModules(wt).map((p) => path.relative(wt, p)).sort()).toEqual(
      ["node_modules", path.join("packages", "ui", "node_modules")].sort(),
    );
    safeRemoveDir(wt);
    expect(fs.existsSync(wt)).toBe(false);
    targetIntact();
  });

  it("findNodeModules does not descend into links", () => {
    createFileStructure(outside, { "node_modules/x.js": "z" });
    fs.symlinkSync(outside, path.join(wt, "linked"), LINK);
    const found = findNodeModules(wt).map((p) => path.relative(wt, p));
    expect(found).toEqual(["node_modules"]);
  });

  it("a link passed directly is unlinked, not emptied", () => {
    const link = path.join(ctx.root, "direct");
    fs.symlinkSync(outside, link, LINK);
    safeRemoveDir(link);
    expect(fs.existsSync(link)).toBe(false);
    targetIntact();
  });
});
