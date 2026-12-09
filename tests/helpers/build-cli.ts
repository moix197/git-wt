import { execFileSync } from "node:child_process";
import path from "node:path";

/**
 * Build dist/index.cjs once before any test file runs. The CLI tests spawn it;
 * building per file let one file's `tsup` (clean: true) wipe dist/ while
 * another file was building or running the CLI.
 */
export default function setup(): void {
  execFileSync("pnpm", ["exec", "tsup"], { cwd: path.resolve(__dirname, "../.."), stdio: "pipe", shell: true });
}
