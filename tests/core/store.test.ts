import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createTempDir, type TempDirContext } from "../helpers/mock-fs.js";
import { readJson, updateJson, withLock, writeJsonAtomic } from "../../src/core/store.js";

describe("JSON store", () => {
  let ctx: TempDirContext;
  beforeEach(() => (ctx = createTempDir("store-")));
  afterEach(() => {
    vi.restoreAllMocks();
    ctx.cleanup();
  });

  it("readers survive a missing or half-written file", () => {
    const f = path.join(ctx.root, "s.json");
    expect(readJson(f, () => ({ n: 0 }))).toEqual({ n: 0 });
    fs.writeFileSync(f, '{"n": 1, "x":');
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(readJson(f, () => ({ n: 0 }))).toEqual({ n: 0 });
  });

  it("writes atomically, leaves no temp or lock files, and releases the lock when the update throws", () => {
    const f = path.join(ctx.root, "s.json");
    writeJsonAtomic(f, { n: 1 });
    updateJson(f, () => ({ n: 0 }), (d: { n: number }) => {
      d.n++;
    });
    expect(JSON.parse(fs.readFileSync(f, "utf-8"))).toEqual({ n: 2 });
    expect(() => withLock(f, () => {
      throw new Error("boom");
    })).toThrow("boom");
    expect(fs.readdirSync(ctx.root)).toEqual(["s.json"]);
  });

  it("takes over a stale lock left by a killed process", () => {
    const f = path.join(ctx.root, "s.json");
    fs.writeFileSync(`${f}.lock`, "99999");
    const old = new Date(Date.now() - 5 * 60_000);
    fs.utimesSync(`${f}.lock`, old, old);
    expect(withLock(f, () => 42)).toBe(42);
    expect(fs.existsSync(`${f}.lock`)).toBe(false);
  });
});
