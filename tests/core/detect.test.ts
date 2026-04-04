import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createTempDir, createFileStructure, type TempDirContext } from "../helpers/mock-fs.js";
import { detectPackageManager, detectMonorepoTool, detectEnvironment } from "../../src/core/detect.js";

describe("core/detect", () => {
  let ctx: TempDirContext;

  beforeEach(() => {
    ctx = createTempDir("detect-test-");
  });

  afterEach(() => {
    ctx.cleanup();
  });

  describe("detectPackageManager", () => {
    it("detects pnpm from lockfile", () => {
      createFileStructure(ctx.root, { "pnpm-lock.yaml": "" });
      expect(detectPackageManager(ctx.root)).toBe("pnpm");
    });

    it("detects yarn from lockfile", () => {
      createFileStructure(ctx.root, { "yarn.lock": "" });
      expect(detectPackageManager(ctx.root)).toBe("yarn");
    });

    it("detects bun from bun.lockb", () => {
      createFileStructure(ctx.root, { "bun.lockb": "" });
      expect(detectPackageManager(ctx.root)).toBe("bun");
    });

    it("detects bun from bun.lock", () => {
      createFileStructure(ctx.root, { "bun.lock": "" });
      expect(detectPackageManager(ctx.root)).toBe("bun");
    });

    it("detects npm from package-lock.json", () => {
      createFileStructure(ctx.root, { "package-lock.json": "{}" });
      expect(detectPackageManager(ctx.root)).toBe("npm");
    });

    it("detects from packageManager field in package.json", () => {
      createFileStructure(ctx.root, {
        "package.json": JSON.stringify({ packageManager: "pnpm@9.0.0" }),
      });
      expect(detectPackageManager(ctx.root)).toBe("pnpm");
    });

    it("prefers lockfile over packageManager field", () => {
      createFileStructure(ctx.root, {
        "yarn.lock": "",
        "package.json": JSON.stringify({ packageManager: "pnpm@9.0.0" }),
      });
      expect(detectPackageManager(ctx.root)).toBe("yarn");
    });

    it("falls back to npm when nothing found", () => {
      expect(detectPackageManager(ctx.root)).toBe("npm");
    });
  });

  describe("detectMonorepoTool", () => {
    it("detects turbo from turbo.json", () => {
      createFileStructure(ctx.root, { "turbo.json": "{}" });
      expect(detectMonorepoTool(ctx.root)).toBe("turbo");
    });

    it("detects nx from nx.json", () => {
      createFileStructure(ctx.root, { "nx.json": "{}" });
      expect(detectMonorepoTool(ctx.root)).toBe("nx");
    });

    it("returns null when no monorepo tool found", () => {
      expect(detectMonorepoTool(ctx.root)).toBeNull();
    });

    it("prefers turbo when both exist", () => {
      createFileStructure(ctx.root, { "turbo.json": "{}", "nx.json": "{}" });
      expect(detectMonorepoTool(ctx.root)).toBe("turbo");
    });
  });
});
