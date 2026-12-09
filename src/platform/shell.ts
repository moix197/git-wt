import { execFileSync, execSync } from "node:child_process";

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: "pipe" | "inherit" | "ignore";
}

/** Block the (synchronous) CLI for `ms` milliseconds. */
export function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * git failing to read or lock its config because another git process is
 * rewriting it at that moment (parallel git-wt sessions; on Windows a reader
 * fails while the writer renames config.lock over config). git stops before
 * doing any work in these cases, so the command can simply be run again.
 */
const TRANSIENT_GIT_CONFIG =
  /unknown error occurred while reading the configuration files|could not lock config file|unable to access '[^']*config'/;

/**
 * Safe command execution using execFileSync with argument arrays.
 * Prevents command injection via crafted config values.
 * Output is trimmed unless `raw` is set.
 */
export function exec(
  cmd: string,
  args: string[],
  opts: ExecOptions & { raw?: boolean } = {},
): string {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = execFileSync(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: opts.stdio ?? "pipe",
        encoding: "utf-8",
      });
      if (typeof result !== "string") return "";
      return opts.raw ? result : result.trim();
    } catch (err) {
      const stderr = String((err as { stderr?: unknown }).stderr ?? "");
      if (cmd !== "git" || attempt >= 40 || !TRANSIENT_GIT_CONFIG.test(stderr)) throw err;
      sleep(25 + Math.floor(Math.random() * 50));
    }
  }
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
