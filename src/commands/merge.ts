import { Command } from "commander";
import { exec } from "../platform/shell.js";
import { foreignMessage, getDirtyEntries, getWorktreeMeta, inspectWorktree, listWorktrees } from "../core/worktree.js";
import { getCommonDir, getRepoRoot, isPathInside, samePath } from "../core/config.js";

/**
 * Why `dir` is not, right now, a checkout of this repository with `branch`
 * checked out (null if it is). `git -C <dir>` walks up to a parent repository
 * when <dir> has no usable .git, so every git command that changes something
 * in a checkout is preceded by this check.
 */
export function checkoutProblem(dir: string, branch: string, commonDir: string): string | null {
  let common: string, top: string;
  try {
    [common, top] = exec("git", [
      "-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel",
    ]).split(/\r?\n/);
  } catch {
    return `git cannot use ${dir} as a checkout`;
  }
  if (!common || !samePath(common, commonDir)) return `${dir} belongs to another repository (${common})`;
  if (!top || !samePath(top, dir)) return `git resolves ${dir} to ${top}`;
  let head = "";
  try {
    head = exec("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"]);
  } catch {
    return `${dir} has no branch checked out (detached HEAD)`;
  }
  if (head !== branch) return `${dir} has '${head}' checked out, not '${branch}'`;
  return null;
}

export const mergeCommand = new Command("merge")
  .description("Merge a worktree branch back into its source branch")
  .argument("<branch>", "Branch to merge")
  .option("--into <target>", "Override merge target (default: the --from branch)")
  .option("--pull", "Fetch the target branch from origin before merging")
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

    // Find both worktrees: the feature branch and the target branch.
    // We need each branch's actual checkout location so we can run git
    // commands there directly, regardless of where git-wt was invoked from.
    const worktrees = listWorktrees();
    const featureWt = worktrees.find((w) => w.branch === branch);
    if (!featureWt) {
      console.error(`Error: No worktree found for branch '${branch}'.`);
      process.exit(1);
    }

    const targetIndex = worktrees.findIndex((w) => w.branch === target);
    const targetWt = worktrees[targetIndex];
    if (!targetWt) {
      console.error(
        `Error: Target branch '${target}' is not checked out in any worktree.\n` +
        `Check it out first, or use --into to specify a different target.`,
      );
      process.exit(1);
    }

    // Check for uncommitted changes in the feature worktree. Content under
    // shared links (junctions/symlinks) belongs to their targets, not this branch.
    // Only run git inside it if it really is this repository's worktree for the branch.
    const identity = inspectWorktree(featureWt.path);
    if (identity.kind === "foreign") {
      console.error(foreignMessage(branch, featureWt.path, identity.detail));
      process.exit(1);
    }
    if (identity.kind !== "ok") {
      console.error(
        identity.kind === "missing"
          ? `Error: the worktree directory ${featureWt.path} does not exist.`
          : `Error: ${identity.detail}.`,
      );
      process.exit(1);
    }

    // The target is changed too (pull, fast-forward): it must be the main
    // checkout or pass the same identity check as the feature worktree.
    const commonDir = getCommonDir();
    let targetDir = targetWt.path;
    if (targetIndex === 0) {
      try {
        targetDir = getRepoRoot(); // the listed path can be the git dir (submodules)
      } catch {
        // cannot locate it from here: verified below like any other path
      }
    } else {
      const targetId = inspectWorktree(targetWt.path, commonDir);
      if (targetId.kind === "foreign") {
        console.error(foreignMessage(target, targetWt.path, targetId.detail));
        process.exit(1);
      }
      if (targetId.kind !== "ok") {
        console.error(
          `Error: the worktree of the target '${target}' at ${targetWt.path} cannot be used: ` +
            (targetId.kind === "missing" ? "it does not exist" : targetId.detail) +
            `.\nNothing was merged or changed.`,
        );
        process.exit(1);
      }
    }
    const verify = (dir: string, br: string, what: string) => {
      const problem = checkoutProblem(dir, br, commonDir);
      if (problem) {
        console.error(`Error: refusing to touch the ${what} checkout: ${problem}.\nNothing (further) was changed there.`);
        process.exit(1);
      }
    };
    verify(targetDir, target, `target '${target}'`);
    verify(featureWt.path, branch, `'${branch}'`);

    try {
      if (getDirtyEntries(featureWt.path).length > 0) {
        console.error(
          `Error: Worktree '${branch}' has uncommitted changes. Commit or stash them first.`,
        );
        process.exit(1);
      }
    } catch {
      console.warn("Warning: Could not verify worktree cleanliness.");
    }

    // Optionally fetch the target branch from origin
    if (opts.pull) {
      console.log(`Pulling latest '${target}' from origin...`);
      try {
        verify(targetDir, target, `target '${target}'`);
        exec("git", ["-C", targetDir, "pull", "--ff-only"]);
      } catch {
        console.error(
          `Error: Failed to pull '${target}' from origin. Resolve any issues and try again.`,
        );
        process.exit(1);
      }
    }

    // Step 1: Merge the target INTO the feature branch (inside the feature worktree).
    // This ensures any conflicts are resolved in the worktree where the user works.
    console.log(`Merging '${target}' into '${branch}' (in worktree)...`);
    try {
      verify(featureWt.path, branch, `'${branch}'`);
      const mergeOutput = exec("git", ["-C", featureWt.path, "merge", target]);
      if (mergeOutput) console.log(mergeOutput);
    } catch {
      // Merge conflicted — show the conflicted files and guide the user
      let conflictedFiles = "";
      try {
        conflictedFiles = exec("git", [
          "-C", featureWt.path, "diff", "--name-only", "--diff-filter=U",
        ]);
      } catch {
        // ignore — best-effort listing
      }

      console.error(`\nMerge conflicts detected while merging '${target}' into '${branch}'.`);
      if (conflictedFiles) {
        console.error(`\nConflicted files:\n${conflictedFiles}`);
      }
      console.error(
        `\nResolve the conflicts in the worktree at:\n  ${featureWt.path}\n` +
        `Then commit the resolution and re-run:\n  git-wt merge ${branch}${opts.into ? ` --into ${target}` : ""}${opts.pull ? " --pull" : ""}${opts.remove ? " --remove" : ""}`,
      );
      process.exit(1);
    }

    // Step 2: Fast-forward the target branch to include the feature branch.
    // Run this in the worktree where the target is actually checked out, so
    // we don't need to `checkout` (which would fail if target is checked out
    // in a different worktree than where git-wt was invoked).
    console.log(`Fast-forwarding '${target}' to include '${branch}'...`);
    verify(targetDir, target, `target '${target}'`);
    try {
      exec("git", ["-C", targetDir, "merge", "--ff-only", branch]);
      console.log(`Successfully merged '${branch}' into '${target}'.`);
    } catch {
      console.error(
        `Error: Fast-forward of '${target}' to '${branch}' failed.\n` +
        `This is unexpected — the feature branch should already contain '${target}'.\n` +
        `Check the state of both branches.`,
      );
      process.exit(1);
    }

    // Optionally remove the worktree (and the now-merged branch)
    if (opts.remove) {
      // The worktree cannot be deleted while we are inside it (Windows keeps it
      // busy). The merge stands; removal is skipped deliberately, not an error.
      if (isPathInside(process.cwd(), featureWt.path)) {
        console.log(
          `\nSkipped removing the worktree: the current directory is inside it.\n` +
            `The merge is complete. To remove it, run from the main checkout (${targetDir}):\n` +
            `  git-wt remove ${branch} --delete-branch`,
        );
        return;
      }
      // Checks still apply (worktree must be clean and merged into the target).
      const { performRemove } = await import("./remove.js");
      await performRemove(branch, { yes: true, deleteBranch: true, base: target });
    }
  });
