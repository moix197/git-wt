import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createTempDir, createFileStructure, type TempDirContext } from "../helpers/mock-fs.js";
import { isJunction, removeSymlinksFirst, safeRemoveDir, safeSymlink } from "../../src/platform/fs.js";

describe("platform/fs", () => {
  let ctx: TempDirContext;

  beforeEach(() => {
    ctx = createTempDir("fs-test-");
  });

  afterEach(() => {
    ctx.cleanup();
  });

  describe("isJunction", () => {
    it("returns false for a regular file", () => {
      const file = path.join(ctx.root, "file.txt");
      fs.writeFileSync(file, "hello");
      expect(isJunction(file)).toBe(false);
    });

    it("returns false for a regular directory", () => {
      const dir = path.join(ctx.root, "dir");
      fs.mkdirSync(dir);
      expect(isJunction(dir)).toBe(false);
    });

    it("returns true for a directory junction/symlink", () => {
      const target = path.join(ctx.root, "target-dir");
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "file.txt"), "hello");
      const link = path.join(ctx.root, "link");
      // Use junction on Windows (no admin needed), symlink on Unix
      if (process.platform === "win32") {
        fs.symlinkSync(target, link, "junction");
      } else {
        fs.symlinkSync(target, link);
      }
      expect(isJunction(link)).toBe(true);
    });

    it("returns false for a non-existent path", () => {
      expect(isJunction(path.join(ctx.root, "nope"))).toBe(false);
    });
  });

  describe("removeSymlinksFirst", () => {
    it("removes symlinks but preserves regular files", () => {
      // Use a directory junction (works on Windows without admin)
      const targetDir = path.join(ctx.root, "real-dir");
      fs.mkdirSync(targetDir);
      fs.writeFileSync(path.join(targetDir, "data.txt"), "data");

      const subdir = path.join(ctx.root, "sub");
      fs.mkdirSync(subdir);

      const link = path.join(subdir, "linked-dir");
      if (process.platform === "win32") {
        fs.symlinkSync(targetDir, link, "junction");
      } else {
        fs.symlinkSync(targetDir, link);
      }

      const regular = path.join(subdir, "regular.txt");
      fs.writeFileSync(regular, "keep me");

      removeSymlinksFirst(subdir);

      // Symlink should be gone
      expect(fs.existsSync(link)).toBe(false);
      // Regular file should remain
      expect(fs.existsSync(regular)).toBe(true);
      // Original target should be untouched
      expect(fs.readFileSync(path.join(targetDir, "data.txt"), "utf-8")).toBe("data");
    });

    it("handles nested directories with symlinks", () => {
      const target = path.join(ctx.root, "target-dir");
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "important.txt"), "don't delete");

      const nested = path.join(ctx.root, "parent", "child");
      fs.mkdirSync(nested, { recursive: true });

      // Create junction/symlink to target dir
      if (process.platform === "win32") {
        fs.symlinkSync(target, path.join(nested, "linked"), "junction");
      } else {
        fs.symlinkSync(target, path.join(nested, "linked"));
      }

      removeSymlinksFirst(path.join(ctx.root, "parent"));

      // Symlink should be removed
      expect(fs.existsSync(path.join(nested, "linked"))).toBe(false);
      // Target should be untouched
      expect(fs.readFileSync(path.join(target, "important.txt"), "utf-8")).toBe("don't delete");
    });

    it("is a no-op for non-existent directory", () => {
      expect(() => removeSymlinksFirst(path.join(ctx.root, "nope"))).not.toThrow();
    });
  });

  describe("safeRemoveDir", () => {
    it("removes a directory with regular files", () => {
      const dir = path.join(ctx.root, "to-remove");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "file.txt"), "data");

      safeRemoveDir(dir);
      expect(fs.existsSync(dir)).toBe(false);
    });

    it("removes symlinks without following them (no data loss)", () => {
      const safeData = path.join(ctx.root, "safe-data");
      fs.mkdirSync(safeData);
      fs.writeFileSync(path.join(safeData, "precious.txt"), "keep this");

      const toRemove = path.join(ctx.root, "worktree");
      fs.mkdirSync(toRemove);
      fs.writeFileSync(path.join(toRemove, "local.txt"), "can delete");

      // Symlink inside worktree pointing to safe data
      if (process.platform === "win32") {
        fs.symlinkSync(safeData, path.join(toRemove, "linked-data"), "junction");
      } else {
        fs.symlinkSync(safeData, path.join(toRemove, "linked-data"));
      }

      safeRemoveDir(toRemove);

      // Worktree dir is gone
      expect(fs.existsSync(toRemove)).toBe(false);
      // Safe data is untouched
      expect(fs.readFileSync(path.join(safeData, "precious.txt"), "utf-8")).toBe("keep this");
    });

    it("is a no-op for non-existent directory", () => {
      expect(() => safeRemoveDir(path.join(ctx.root, "nope"))).not.toThrow();
    });
  });

  describe("safeSymlink", () => {
    it("creates a junction/symlink to a directory", () => {
      const target = path.join(ctx.root, "target-dir2");
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "file.txt"), "content");

      const link = path.join(ctx.root, "link-dir2");
      safeSymlink(target, link, ctx.root);

      expect(fs.readFileSync(path.join(link, "file.txt"), "utf-8")).toBe("content");
    });

    it("creates a junction/symlink to a directory", () => {
      const target = path.join(ctx.root, "target-dir");
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "file.txt"), "hello");

      const link = path.join(ctx.root, "link-dir");
      safeSymlink(target, link, ctx.root);

      // Should be readable through the link
      expect(fs.readFileSync(path.join(link, "file.txt"), "utf-8")).toBe("hello");
    });

    it("creates parent directories if needed", () => {
      const target = path.join(ctx.root, "target-dir3");
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "file.txt"), "data");

      const link = path.join(ctx.root, "deep", "nested", "link-dir");
      safeSymlink(target, link, ctx.root);

      expect(fs.existsSync(path.join(link, "file.txt"))).toBe(true);
    });
  });
});
