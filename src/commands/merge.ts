import { Command } from "commander";
import { exec } from "../platform/shell.js";
import { getRepoRoot } from "../core/config.js";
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

    // Find the worktree path
    const worktrees = listWorktrees();
    const wt = worktrees.find((w) => w.branch === branch);
    if (!wt) {
      console.error(
        `Error: No worktree found for branch '${branch}'.`,
      );
      process.exit(1);
    }

    // Check for uncommitted changes in the worktree
    try {
      const status = exec("git", ["-C", wt.path, "status", "--porcelain"]);
      if (status.length > 0) {
        console.error(
          `Error: Worktree '${branch}' has uncommitted changes. Commit or stash them first.`,
        );
        process.exit(1);
      }
    } catch {
      console.warn("Warning: Could not verify worktree cleanliness.");
    }

    // Step 1: Merge the target INTO the feature branch (inside the worktree)
    // This ensures any conflicts are resolved in the worktree where the user works.
    console.log(`Merging '${target}' into '${branch}' (in worktree)...`);
    try {
      exec("git", ["-C", wt.path, "merge", target]);
    } catch {
      // Merge conflicted — show the conflicted files and guide the user
      let conflictedFiles = "";
      try {
        conflictedFiles = exec("git", [
          "-C", wt.path, "diff", "--name-only", "--diff-filter=U",
        ]);
      } catch {
        // fallback: ignore if we can't list them
      }

      console.error(`\nMerge conflicts detected while merging '${target}' into '${branch}'.`);
      if (conflictedFiles) {
        console.error(`\nConflicted files:\n${conflictedFiles}`);
      }
      console.error(
        `\nResolve the conflicts in the worktree at:\n  ${wt.path}\n` +
        `Then commit the resolution and re-run:\n  git-wt merge ${branch}${opts.into ? ` --into ${target}` : ""}${opts.remove ? " --remove" : ""}`,
      );
      process.exit(1);
    }

    // Step 2: Fast-forward the target branch to include the feature branch.
    // Since the feature branch now contains all of target's history, this is
    // guaranteed to be a fast-forward.
    const repoRoot = getRepoRoot();
    console.log(`Fast-forwarding '${target}' to include '${branch}'...`);
    try {
      exec("git", ["-C", repoRoot, "checkout", target]);
      exec("git", ["-C", repoRoot, "merge", "--ff-only", branch]);
      console.log(`Successfully merged '${branch}' into '${target}'.`);
    } catch (error) {
      console.error(
        `Error: Fast-forward merge failed. This is unexpected — the feature branch ` +
        `should already contain '${target}'. Check the state of both branches.`,
      );
      process.exit(1);
    }

    // Optionally remove the worktree
    if (opts.remove) {
      const { removeCommand } = await import("./remove.js");
      await removeCommand.parseAsync(["node", "git-wt", branch, "--force"]);
    }
  });
