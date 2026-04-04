import { execShell } from "../platform/shell.js";
import type { PackageManager } from "../types.js";

/**
 * Expand tokens in a hook command string.
 * Currently supports: {pm} → detected package manager
 */
export function expandTokens(
  command: string,
  packageManager: PackageManager,
): string {
  return command.replace(/\{pm\}/g, packageManager);
}

/**
 * Run postCreate hooks sequentially in the worktree directory.
 */
export function runHooks(
  commands: string[],
  worktreePath: string,
  packageManager: PackageManager,
): void {
  for (const cmd of commands) {
    const expanded = expandTokens(cmd, packageManager);
    console.log(`Running: ${expanded}`);
    try {
      execShell(expanded, { cwd: worktreePath, stdio: "inherit" });
    } catch (error) {
      console.error(`Hook failed: ${expanded}`);
      throw error;
    }
  }
}
