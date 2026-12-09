import { describe, it, expect } from "vitest";
import { expandTokens } from "../../src/core/hooks.js";

const ctx = (pm: "npm" | "pnpm" | "yarn" | "bun") => ({
  packageManager: pm,
  repo: "r",
  branch: "b",
});

describe("core/hooks", () => {
  describe("expandTokens", () => {
    it("replaces {pm} with npm", () => {
      expect(expandTokens("{pm} install", ctx("npm"))).toBe("npm install");
    });

    it("replaces {pm} with pnpm", () => {
      expect(expandTokens("{pm} install", ctx("pnpm"))).toBe("pnpm install");
    });

    it("replaces {pm} with yarn", () => {
      expect(expandTokens("{pm} install", ctx("yarn"))).toBe("yarn install");
    });

    it("replaces {pm} with bun", () => {
      expect(expandTokens("{pm} install", ctx("bun"))).toBe("bun install");
    });

    it("replaces multiple {pm} occurrences", () => {
      expect(expandTokens("{pm} install && {pm} build", ctx("pnpm"))).toBe(
        "pnpm install && pnpm build",
      );
    });

    it("returns unchanged string when no tokens", () => {
      expect(expandTokens("echo hello", ctx("npm"))).toBe("echo hello");
    });
  });
});
