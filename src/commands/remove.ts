import path from "node:path";
import { Command } from "commander";
import {
  listWorktrees,
  removeWorktree,
  removeWorktreeMeta,
  sanitizeBranchForDir,
} from "../core/worktree.js";
import { deallocatePort } from "../core/ports.js";
import { loadConfig, getRepoRoot } from "../core/config.js";
import { detectEnvironment } from "../core/detect.js";
import { runHooks } from "../core/hooks.js";
import { safeRemoveDir } from "../platform/fs.js";
import { exec } from "../platform/shell.js";
import * as readline from "node:readline";

export const removeCommand = new Command("remove")
  .description("Remove a worktree safely")
  .argument("<branch>", "Branch name of the worktree to remove")
  .option("--force", "Skip confirmation prompt")
  .option("--delete-branch", "Also delete the branch after removing the worktree")
  .action(async (branch: string, opts) => {
    const worktrees = listWorktrees();
    const wt = worktrees.find((w) => w.branch === branch);

    if (!wt) {
      console.error(`Error: No worktree found for branch '${branch}'.`);
      process.exit(1);
    }

    if (!opts.force) {
      const confirmed = await confirm(
        `Remove worktree for '${branch}' at ${wt.path}? (y/N) `,
      );
      if (!confirmed) {
        console.log("Cancelled.");
        return;
      }
    }

    // Run preRemove hooks BEFORE any destructive action.
    // The worktree still exists at this point so hooks can reach files in it.
    const repoRoot = getRepoRoot();
    const config = loadConfig(repoRoot);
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

    console.log("Removing symlinks/junctions...");
    safeRemoveDir(wt.path);

    console.log("Cleaning up git worktree...");
    try {
      removeWorktree(wt.path);
    } catch {
      // Already removed by safeRemoveDir, just prune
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
