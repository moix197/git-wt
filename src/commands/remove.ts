import path from "node:path";
import { Command } from "commander";
import {
  listWorktrees,
  removeWorktree,
  removeWorktreeMeta,
  sanitizeBranchForDir,
  resolveBase,
  isMerged,
  getDirtyEntries,
} from "../core/worktree.js";
import { deallocatePort } from "../core/ports.js";
import { loadConfig, getRepoRoot } from "../core/config.js";
import { detectEnvironment } from "../core/detect.js";
import { runHooks } from "../core/hooks.js";
import { safeRemoveDir } from "../platform/fs.js";
import { exec } from "../platform/shell.js";
import * as readline from "node:readline";

export interface RemoveOptions {
  /** Bypass the dirty / unmerged safety checks (and the prompt). */
  force?: boolean;
  /** Skip only the confirmation prompt. */
  yes?: boolean;
  deleteBranch?: boolean;
  /** Check merge status against this ref instead of the recorded base. */
  base?: string;
}

function normalize(p: string): string {
  const r = path.resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/** True if `dir` is `root` or inside it. */
export function isInside(dir: string, root: string): boolean {
  const d = normalize(dir);
  const r = normalize(root);
  return d === r || d.startsWith(r + path.sep);
}

export async function performRemove(branch: string, opts: RemoveOptions): Promise<void> {
  const worktrees = listWorktrees();
  const wt = worktrees.find((w) => w.branch === branch);

  if (!wt) {
    console.error(`Error: No worktree found for branch '${branch}'.`);
    process.exit(1);
  }

  const repoRoot = getRepoRoot();
  if (normalize(wt.path) === normalize(repoRoot)) {
    console.error(`Error: '${branch}' is the main checkout; it cannot be removed.`);
    process.exit(1);
  }

  // The directory is in use (and on Windows cannot be deleted) when we run
  // from inside it. Refuse up front, before touching anything.
  if (isInside(process.cwd(), wt.path)) {
    console.error(
      `Error: current directory is inside the worktree being removed:\n  ${wt.path}\n` +
        `Run 'git-wt remove ${branch}' from the main checkout (${repoRoot}) or another directory.`,
    );
    process.exit(1);
  }

  const config = loadConfig(repoRoot);

  // Safety checks (bypassed only by --force)
  if (!opts.force) {
    const problems: string[] = [];

    let dirty: string[] = [];
    try {
      dirty = getDirtyEntries(wt.path);
    } catch {
      problems.push("could not verify whether the worktree has uncommitted changes");
    }
    if (dirty.length > 0) {
      const shown = dirty.slice(0, 10).join("\n    ");
      const more = dirty.length > 10 ? `\n    ... and ${dirty.length - 10} more` : "";
      problems.push(
        `worktree has uncommitted changes (${dirty.length} entr${dirty.length === 1 ? "y" : "ies"}, incl. untracked):\n    ${shown}${more}`,
      );
    }

    const base = opts.base ?? resolveBase(branch, config.baseBranch);
    if (!base) {
      problems.push("could not determine the base branch to check merge status against");
    } else if (!isMerged(branch, base)) {
      problems.push(`branch '${branch}' has commits not merged into '${base}'`);
    }

    if (problems.length > 0) {
      console.error(`Refusing to remove worktree '${branch}' at ${wt.path}:`);
      for (const p of problems) console.error(`  - ${p}`);
      console.error(`\nNothing was removed. Use '--force' to remove it anyway (this discards that work).`);
      process.exit(1);
    }
  }

  // Prompt only when interactive; --yes / --force / no TTY skip just the prompt.
  if (!opts.force && !opts.yes && process.stdin.isTTY) {
    const confirmed = await confirm(`Remove worktree for '${branch}' at ${wt.path}? (y/N) `);
    if (!confirmed) {
      console.log("Cancelled.");
      return;
    }
  }

  // Run preRemove hooks BEFORE any destructive action.
  // The worktree still exists at this point so hooks can reach files in it.
  if (config.preRemove.length > 0) {
    const env = detectEnvironment(repoRoot);
    const hookContext = {
      packageManager: env.packageManager,
      repo: path.basename(repoRoot),
      branch: sanitizeBranchForDir(branch),
    };
    console.log("Running pre-remove hooks...");
    try {
      runHooks(config.preRemove, wt.path, hookContext);
    } catch {
      console.error(
        `Pre-remove hooks failed. Worktree was NOT removed.\n` +
          `Fix the hook or run 'git-wt remove ${branch} --force' after manual cleanup.`,
      );
      process.exit(1);
    }
  }

  console.log("Removing node_modules, then unlinking symlinks/junctions...");
  safeRemoveDir(wt.path);

  console.log("Cleaning up git worktree...");
  try {
    removeWorktree(wt.path);
  } catch {
    // Directory already gone: just drop the registration
    exec("git", ["worktree", "prune"]);
  }

  deallocatePort(branch);
  removeWorktreeMeta(branch);

  if (opts.deleteBranch) {
    console.log(`Deleting branch '${branch}'...`);
    try {
      exec("git", ["branch", "-d", branch]);
    } catch {
      console.error(
        `Warning: Could not delete branch '${branch}'. It may have unmerged commits.\n` +
          `Use 'git branch -D ${branch}' to force-delete it if you're sure.`,
      );
    }
  }

  console.log(`Worktree '${branch}' removed successfully.`);
}

export const removeCommand = new Command("remove")
  .description("Remove a worktree safely (refuses if dirty or unmerged unless --force)")
  .argument("<branch>", "Branch name of the worktree to remove")
  .option("--force", "Remove even if there are uncommitted changes or unmerged commits")
  .option("-y, --yes", "Skip the confirmation prompt (safety checks still apply)")
  .option("--delete-branch", "Also delete the branch after removing the worktree")
  .action(async (branch: string, opts) => {
    await performRemove(branch, opts);
  });

function confirm(prompt: string): Promise<boolean> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
    });
  });
}
