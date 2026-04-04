import { Command } from "commander";
import { listWorktrees, removeWorktree, removeWorktreeMeta } from "../core/worktree.js";
import { deallocatePort } from "../core/ports.js";
import { safeRemoveDir } from "../platform/fs.js";
import * as readline from "node:readline";

export const removeCommand = new Command("remove")
  .description("Remove a worktree safely")
  .argument("<branch>", "Branch name of the worktree to remove")
  .option("--force", "Skip confirmation prompt")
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

    console.log("Removing symlinks/junctions...");
    safeRemoveDir(wt.path);

    console.log("Cleaning up git worktree...");
    try {
      removeWorktree(wt.path);
    } catch {
      // Already removed by safeRemoveDir, just prune
      const { exec } = await import("../platform/shell.js");
      exec("git", ["worktree", "prune"]);
    }

    deallocatePort(branch);
    removeWorktreeMeta(branch);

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
