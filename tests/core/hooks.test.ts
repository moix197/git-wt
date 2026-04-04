import { describe, it, expect } from "vitest";
import { expandTokens } from "../../src/core/hooks.js";

describe("core/hooks", () => {
  describe("expandTokens", () => {
    it("replaces {pm} with npm", () => {
      expect(expandTokens("{pm} install", "npm")).toBe("npm install");
    });

    it("replaces {pm} with pnpm", () => {
      expect(expandTokens("{pm} install", "pnpm")).toBe("pnpm install");
    });

    it("replaces {pm} with yarn", () => {
      expect(expandTokens("{pm} install", "yarn")).toBe("yarn install");
    });

    it("replaces {pm} with bun", () => {
      expect(expandTokens("{pm} install", "bun")).toBe("bun install");
    });

    it("replaces multiple {pm} occurrences", () => {
      expect(expandTokens("{pm} install && {pm} build", "pnpm")).toBe(
        "pnpm install && pnpm build",
      );
    });

    it("returns unchanged string when no tokens", () => {
      expect(expandTokens("echo hello", "npm")).toBe("echo hello");
    });
  });
});
