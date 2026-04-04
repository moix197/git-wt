import { describe, it, expect } from "vitest";
import { exec, execShell } from "../../src/platform/shell.js";

describe("platform/shell", () => {
  describe("exec", () => {
    it("executes a command with argument array", () => {
      const result = exec("git", ["--version"]);
      expect(result).toMatch(/git version/);
    });

    it("returns trimmed output", () => {
      const result = exec("node", ["-e", "console.log('  hello  ')"]);
      expect(result).toBe("hello");
    });

    it("respects cwd option", () => {
      const result = exec("node", ["-e", "console.log(process.cwd())"], {
        cwd: process.env.HOME || process.env.USERPROFILE,
      });
      expect(result).toBeTruthy();
    });

    it("throws on non-existent command", () => {
      expect(() => exec("nonexistent-command-xyz", [])).toThrow();
    });

    it("uses argument array (not string interpolation) for safety", () => {
      // This tests that arguments with special shell characters are passed literally
      const result = exec("node", [
        "-e",
        "console.log(process.argv[1])",
        "--",
        "hello; rm -rf /",
      ]);
      expect(result).toBe("hello; rm -rf /");
    });
  });

  describe("execShell", () => {
    it("executes a shell command string", () => {
      const result = execShell("node -e \"console.log('shell')\"");
      expect(result).toBe("shell");
    });
  });
});
