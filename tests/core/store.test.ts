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

describe("stale lock takeover race", () => {
  let ctx: TempDirContext;
  beforeEach(() => (ctx = createTempDir("store-race-")));
  afterEach(() => {
    vi.restoreAllMocks();
    ctx.cleanup();
  });

  it("never takes over a lock that another process took over (and re-created) after the staleness check", () => {
    const f = path.join(ctx.root, "s.json");
    const lock = `${f}.lock`;
    fs.writeFileSync(lock, "99999");
    const old = new Date(Date.now() - 5 * 60_000);
    fs.utimesSync(lock, old, old);

    // Another process wins the takeover right after our stat: it removes the
    // stale lock and creates its own, fresh one. It releases it on our next wait.
    let otherHolds = false;
    let raced = false;
    const realRename = fs.renameSync;
    const realUnlink = fs.unlinkSync;
    const otherTakesOver = (p: fs.PathLike) => {
      if (raced || String(p) !== lock) return;
      raced = true;
      realUnlink(lock);
      fs.writeFileSync(lock, "other", { flag: "wx" });
      otherHolds = true;
    };
    vi.spyOn(fs, "renameSync").mockImplementation((a, b) => {
      otherTakesOver(a);
      return realRename(a, b);
    });
    vi.spyOn(fs, "unlinkSync").mockImplementation((p) => {
      otherTakesOver(p);
      return realUnlink(p);
    });
    const realOpen = fs.openSync;
    let waits = 0;
    vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      // the other process releases its lock after we have waited a couple of times
      if (String(p) === lock && otherHolds && ++waits > 2) {
        expect(fs.readFileSync(lock, "utf-8")).toBe("other"); // still its lock
        realUnlink(lock);
        otherHolds = false;
      }
      return realOpen(p, flags, mode);
    }) as typeof fs.openSync);

    const result = withLock(f, () => {
      expect(otherHolds).toBe(false); // mutual exclusion held
      return 7;
    });
    expect(raced).toBe(true);
    expect(result).toBe(7);
    expect(fs.readdirSync(ctx.root)).toEqual([]);
  });
});
