import { execFileSync, execSync } from "node:child_process";

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: "pipe" | "inherit" | "ignore";
}

/**
 * Safe command execution using execFileSync with argument arrays.
 * Prevents command injection via crafted config values.
 */
export function exec(
  cmd: string,
  args: string[],
  opts: ExecOptions = {},
): string {
  const result = execFileSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdio: opts.stdio ?? "pipe",
    encoding: "utf-8",
  });
  return typeof result === "string" ? result.trim() : "";
}

/**
 * Run a shell command string. Only used for user-defined postCreate hooks
 * where shell features (pipes, &&, etc.) may be needed.
 * Input should be validated before calling this.
 */
export function execShell(
  command: string,
  opts: ExecOptions = {},
): string {
  const result = execSync(command, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdio: opts.stdio ?? "pipe",
    encoding: "utf-8",
  });
  return typeof result === "string" ? result.trim() : "";
}
