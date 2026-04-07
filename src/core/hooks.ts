import { execShell } from "../platform/shell.js";
import type { HookContext } from "../types.js";

/**
 * Expand tokens in a hook command string.
 * Supported tokens:
 *   {pm}     → detected package manager
 *   {repo}   → repo directory name
 *   {branch} → sanitized branch name (slashes replaced with --)
 */
export function expandTokens(command: string, context: HookContext): string {
  return command
    .replace(/\{pm\}/g, context.packageManager)
    .replace(/\{repo\}/g, context.repo)
    .replace(/\{branch\}/g, context.branch);
}

/**
 * Run hooks sequentially in the given working directory.
 */
export function runHooks(
  commands: string[],
  cwd: string,
  context: HookContext,
): void {
  for (const cmd of commands) {
    const expanded = expandTokens(cmd, context);
    console.log(`Running: ${expanded}`);
    try {
      execShell(expanded, { cwd, stdio: "inherit" });
    } catch (error) {
      console.error(`Hook failed: ${expanded}`);
      throw error;
    }
  }
}
