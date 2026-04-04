import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { installHooks, uninstallHooks } from "../../src/commands/install-hooks.js";

describe("commands/install-hooks", () => {
  let tempDir: string;
  let settingsPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "git-wt-hooks-"));
    settingsPath = join(tempDir, "settings.json");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe("installHooks", () => {
    it("creates settings file if it does not exist", () => {
      installHooks(settingsPath);
      const content = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(content.customInstructions).toContain("git-wt-managed");
      expect(content.customInstructions).toContain("git-wt create");
    });

    it("appends to existing customInstructions", () => {
      writeFileSync(
        settingsPath,
        JSON.stringify({ customInstructions: "Existing instructions." }),
      );
      installHooks(settingsPath);
      const content = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(content.customInstructions).toContain("Existing instructions.");
      expect(content.customInstructions).toContain("git-wt-managed");
    });

    it("preserves other settings fields", () => {
      writeFileSync(
        settingsPath,
        JSON.stringify({ theme: "dark", customInstructions: "hi" }),
      );
      installHooks(settingsPath);
      const content = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(content.theme).toBe("dark");
    });

    it("is idempotent — does not duplicate on second install", () => {
      installHooks(settingsPath);
      installHooks(settingsPath);
      const content = JSON.parse(readFileSync(settingsPath, "utf-8"));
      const matches = content.customInstructions.match(/git-wt-managed/g);
      expect(matches).toHaveLength(1);
    });
  });

  describe("uninstallHooks", () => {
    it("removes git-wt block from customInstructions", () => {
      installHooks(settingsPath);
      uninstallHooks(settingsPath);
      const content = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(content.customInstructions).toBeUndefined();
    });

    it("preserves other custom instructions after uninstall", () => {
      writeFileSync(
        settingsPath,
        JSON.stringify({ customInstructions: "Keep this." }),
      );
      installHooks(settingsPath);
      uninstallHooks(settingsPath);
      const content = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(content.customInstructions).toBe("Keep this.");
    });

    it("does nothing when no settings file exists", () => {
      // Should not throw
      uninstallHooks(settingsPath);
    });

    it("does nothing when hooks are not installed", () => {
      writeFileSync(
        settingsPath,
        JSON.stringify({ customInstructions: "Other stuff." }),
      );
      uninstallHooks(settingsPath);
      const content = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(content.customInstructions).toBe("Other stuff.");
    });
  });
});
