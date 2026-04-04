import { Command } from "commander";
import { exec } from "../platform/shell.js";
import { getWorktreeMeta, listWorktrees } from "../core/worktree.js";

export const mergeCommand = new Command("merge")
  .description("Merge a worktree branch back into its source branch")
  .argument("<branch>", "Branch to merge")
  .option("--into <target>", "Override merge target (default: the --from branch)")
  .option("--remove", "Remove the worktree after successful merge")
  .action(async (branch: string, opts) => {
    // Look up metadata to find the source branch
    const meta = getWorktreeMeta(branch);

    let target: string;
    if (opts.into) {
      target = opts.into;
    } else if (meta) {
      target = meta.from;
    } else {
      console.error(
        `Error: No metadata found for branch '${branch}'. Use --into <target> to specify merge target.`,
      );
      process.exit(1);
    }

    // Check for uncommitted changes in the worktree
    const worktrees = listWorktrees();
    const wt = worktrees.find((w) => w.branch === branch);
    if (wt) {
      try {
        const status = exec("git", [
          "-C",
          wt.path,
          "status",
          "--porcelain",
        ]);
        if (status.length > 0) {
          console.error(
            `Error: Worktree '${branch}' has uncommitted changes. Commit or stash them first.`,
          );
          process.exit(1);
        }
      } catch {
        // If we can't check, warn but continue
        console.warn("Warning: Could not verify worktree cleanliness.");
      }
    }

    // Perform the merge from the main worktree
    console.log(`Merging '${branch}' into '${target}'...`);
    try {
      exec("git", ["checkout", target]);
      exec("git", ["merge", branch]);
      console.log(`Successfully merged '${branch}' into '${target}'.`);
    } catch (error) {
      console.error(`Merge failed. Resolve conflicts and try again.`);
      process.exit(1);
    }

    // Optionally remove the worktree
    if (opts.remove) {
      const { removeCommand } = await import("./remove.js");
      await removeCommand.parseAsync(["node", "git-wt", branch, "--force"]);
    }
  });
