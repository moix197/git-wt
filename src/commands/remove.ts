import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import {
  listWorktrees,
  unregisterWorktree,
  removeWorktreeMeta,
  sanitizeBranchForDir,
  resolveBase,
  isMerged,
  getDirtyEntries,
  inspectWorktree,
  foreignMessage,
  findAdminDir,
  hasRemoveMarker,
  writeRemoveMarker,
  clearRemoveMarker,
  type WorktreeIdentity,
} from "../core/worktree.js";
import { deallocatePort } from "../core/ports.js";
import { loadConfig, getRepoRoot, getCommonDir, isPathInside } from "../core/config.js";
import { detectEnvironment } from "../core/detect.js";
import { runHooks } from "../core/hooks.js";
import { isLinkPath, lexicalPath, linkedAncestor, safeRemoveDir } from "../platform/fs.js";
import { exec } from "../platform/shell.js";
import type { WorktreeInfo } from "../types.js";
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

/** True if `dir` is `root` or inside it (real paths, so 8.3 short names and links cannot slip past). */
export function isInside(dir: string, root: string): boolean {
  return isPathInside(dir, root);
}

/**
 * Why a worktree must never be removed, even with --force (null if it may be).
 * `index` is its position in `git worktree list` (0 = the main worktree, whose
 * listed path may even be the git dir itself for submodules and separate git
 * dirs). Removing a directory that contains the common git dir would destroy
 * the repository.
 */
export function protectedTargetReason(index: number, wtPath: string, commonDir: string): string | null {
  if (index === 0) {
    return "it is the main worktree (the repository's own checkout)";
  }
  if (isPathInside(commonDir, wtPath)) {
    return `it contains the repository's git directory (${commonDir})`;
  }
  return null;
}

/**
 * Other registered worktrees that deleting `wt` would delete: those whose real
 * path lies inside it (a `.worktrees/` layout) or IS it (two entries reaching
 * one directory, e.g. through a junction).
 */
export function nestedWorktrees(worktrees: WorktreeInfo[], wt: WorktreeInfo): WorktreeInfo[] {
  return worktrees.filter((w) => w !== wt && isPathInside(w.path, wt.path));
}

/**
 * Initialised submodules of a worktree: entries of its admin dir's `modules`
 * (where git keeps a worktree's submodule git dirs) and, when git can read
 * the worktree, gitlinks whose directory has a `.git`.
 */
export function initialisedSubmodules(wtPath: string, adminDir: string | undefined, identityOk: boolean): string[] {
  const found = new Set<string>();
  if (adminDir) {
    try {
      for (const e of fs.readdirSync(path.join(adminDir, "modules"))) found.add(e);
    } catch {
      // no modules dir
    }
  }
  if (identityOk) {
    let staged = "";
    try {
      staged = exec("git", ["-C", wtPath, "ls-files", "-s", "-z"]);
    } catch {
      // cannot list: the dirty check reports git failures
    }
    for (const entry of staged.split("\0")) {
      const m = /^160000 [0-9a-f]+ \d+\t(.+)$/.exec(entry);
      if (m && fs.existsSync(path.join(wtPath, m[1], ".git"))) found.add(m[1]);
    }
  }
  return [...found];
}

function fail(lines: string[]): never {
  for (const l of lines) console.error(l);
  process.exit(1);
}

export async function performRemove(branch: string, opts: RemoveOptions): Promise<void> {
  const worktrees = listWorktrees();
  const index = worktrees.findIndex((w) => w.branch === branch);
  const wt = worktrees[index];

  if (!wt) {
    fail([`Error: No worktree found for branch '${branch}'.`]);
  }

  // Never overridable: the main worktree, or anything holding the git dir.
  const commonDir = getCommonDir();
  const protectedReason = protectedTargetReason(index, wt.path, commonDir);
  if (protectedReason) {
    fail([`Error: refusing to remove '${branch}' at ${wt.path}: ${protectedReason}. --force does not override this.`]);
  }

  // The directory is in use (and on Windows cannot be deleted) when we run
  // from inside it. Refuse up front, before touching anything.
  if (isInside(process.cwd(), wt.path)) {
    fail([
      `Error: current directory is inside the worktree being removed:\n  ${wt.path}\n` +
        `Run 'git-wt remove ${branch}' from the main checkout or another directory.`,
    ]);
  }

  // Never overridable: a path reached through a link names some other
  // directory than it appears to (possibly another worktree's).
  const via = linkedAncestor(wt.path);
  if (via) {
    fail([
      `Error: refusing to remove '${branch}' at ${wt.path}: it is reached through the link ${via},`,
      `so it may lead into another worktree or outside this repository. Nothing was removed.`,
      `--force does not override this. Check where it leads, delete it by hand if it is really this`,
      `worktree's, then run 'git worktree prune'.`,
    ]);
  }

  // The registered path itself is a link: the only thing removed is that one
  // link (never what it points at) and this entry's registration.
  const pathIsLink = isLinkPath(wt.path);
  const adminDir = findAdminDir(commonDir, wt.path);

  // Never overridable either: a directory at the path that is not this
  // worktree (another repository, another worktree), or one holding other
  // registered worktrees.
  let identity: WorktreeIdentity = { kind: "missing", adminDir };
  if (!pathIsLink) {
    identity = inspectWorktree(wt.path, commonDir);
    if (identity.kind === "foreign") {
      fail([foreignMessage(branch, wt.path, identity.detail)]);
    }
  }
  const nested = nestedWorktrees(worktrees, wt);
  if (nested.length > 0) {
    fail([
      `Error: refusing to remove '${branch}' at ${wt.path}: other registered worktrees are inside it or are the same directory:`,
      ...nested.map((n) => `  - ${n.path}${n.branch ? ` (${n.branch})` : ""}`),
      `Removing it would delete them and their uncommitted work. Remove or move them first.`,
      `--force does not override this.`,
    ]);
  }

  const resumeCmd = `git-wt remove ${branch} --force${opts.deleteBranch ? " --delete-branch" : ""}`;
  const rerunCmd =
    `git-wt remove ${branch}${opts.force ? " --force" : opts.yes ? " --yes" : ""}` +
    `${opts.deleteBranch ? " --delete-branch" : ""}`;
  // An earlier `remove` of THIS entry passed its checks and was interrupted.
  // The marker only vouches for remains git can no longer describe (no
  // usable .git). While the worktree is intact its contents can be checked,
  // and may have changed since (new work, or a `git worktree move` that
  // carried the marker along): the normal checks run, and the stale marker is
  // dropped so it can never bless some later directory at this path.
  let resuming = false;
  if (!pathIsLink && hasRemoveMarker(adminDir)) {
    if (identity.kind === "no-git") {
      resuming = true;
    } else if (identity.kind === "ok") {
      try {
        clearRemoveMarker(identity.adminDir, commonDir);
      } catch (err) {
        fail([`Error: could not clear the stale removal marker of '${branch}' (${(err as Error).message}). Nothing was removed.`]);
      }
    }
  }

  // A directory with no .git at all may be anything (a clone's leftovers, an
  // unrelated directory created at that path): it is only ever deleted to
  // finish this entry's own interrupted removal.
  if (identity.kind === "no-git" && !identity.ours && !resuming) {
    fail([
      `Error: ${wt.path} is not recognisably this worktree of '${branch}' (${identity.detail}),`,
      `and no interrupted 'git-wt remove' of it is recorded. It was left alone. --force does not override this.`,
      `If it is a leftover of this worktree, delete it by hand. Otherwise move it elsewhere.`,
      `Then drop the stale registration with 'git worktree prune'.`,
    ]);
  }
  if (resuming && !opts.force) {
    fail([
      `A previous 'git-wt remove ${branch}' was interrupted after its safety checks had passed;`,
      `part of ${wt.path} may already be deleted. Nothing was removed now. To finish it, run:`,
      `  ${resumeCmd}`,
    ]);
  }

  const repoRoot = getRepoRoot();
  const config = loadConfig(repoRoot);
  const exists = pathIsLink || identity.kind !== "missing";

  // Safety checks (bypassed only by --force)
  if (!opts.force) {
    const problems: string[] = [];

    if (wt.locked !== undefined) {
      problems.push(`worktree is locked${wt.locked ? ` (${wt.locked})` : ""}; unlock it with 'git worktree unlock'`);
    }

    if (identity.kind === "no-git") {
      // git cannot describe it (and `git -C` would describe a parent repo instead).
      problems.push(identity.detail);
    }

    // A worktree's submodule git dirs live in its registration
    // (`.git/worktrees/<id>/modules/<name>`), which removal deletes.
    const submodules = initialisedSubmodules(wt.path, adminDir, identity.kind === "ok");
    if (submodules.length > 0) {
      problems.push(
        `worktree has initialised submodules (${submodules.join(", ")}). Their local git data lives in this\n` +
          `    worktree's registration${adminDir ? ` (${path.join(adminDir, "modules")})` : ""} and is deleted with it,\n` +
          `    so any submodule commits not pushed to the submodule's remote would be lost.\n` +
          `    Push them first (e.g. 'git -C <submodule> push'), then use --force`,
      );
    }

    if (identity.kind === "ok") {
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
    }

    const base = opts.base ?? resolveBase(branch, config.baseBranch);
    if (!base) {
      problems.push("could not determine the base branch to check merge status against");
    } else if (!isMerged(branch, base)) {
      problems.push(`branch '${branch}' has commits not merged into '${base}'`);
    }

    if (problems.length > 0) {
      fail([
        `Refusing to remove worktree '${branch}' at ${wt.path}:`,
        ...problems.map((p) => `  - ${p}`),
        `\nNothing was removed. Use '--force' to remove it anyway (this discards that work).`,
      ]);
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

  // Run preRemove hooks BEFORE any destructive action, only in a directory
  // that is verifiably this worktree (not through a link, not on a resume:
  // they ran the first time).
  if (config.preRemove.length > 0 && identity.kind === "ok" && !resuming) {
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
      fail([
        `Pre-remove hooks failed. Worktree was NOT removed.\n` +
          `Fix the hook or run 'git-wt remove ${branch} --force' after manual cleanup.`,
      ]);
    }
  }

  if (pathIsLink) {
    console.log(`${wt.path} is a link: unlinking it (its target is left alone)...`);
    try {
      fs.unlinkSync(wt.path);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      fail([`Error: could not unlink ${wt.path}: ${e.code ? `${e.code}: ` : ""}${e.message}`, `Nothing else was removed.`]);
    }
  } else if (exists) {
    // From here on a re-run may resume: record that the checks passed.
    try {
      if (!adminDir) throw new Error("no admin dir is registered for it");
      writeRemoveMarker(adminDir, commonDir, wt.path);
    } catch (err) {
      fail([`Error: could not record the removal of '${branch}' (${(err as Error).message}). Nothing was removed.`]);
    }
    console.log("Removing node_modules, then unlinking symlinks/junctions...");
    try {
      safeRemoveDir(wt.path);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      fail([
        `Error: could not finish deleting ${wt.path}`,
        `  ${e.code ? `${e.code}: ` : ""}${e.message}`,
        `Part of the worktree may already be deleted. Linked directories (junctions/symlinks) are only`,
        `ever unlinked, never followed, so their targets are untouched.`,
        `Close whatever is using the directory (editor, terminal, dev server), then re-run the same command:`,
        `  ${rerunCmd}`,
        `It checks the worktree again. If it is refused as having uncommitted changes because this removal`,
        `was interrupted part-way (files it had already deleted show as deleted), check the list it prints:`,
        `--force discards whatever is left in the worktree, including anything added since.`,
      ]);
    }
  }

  console.log("Cleaning up git worktree...");
  try {
    unregisterWorktree(wt.path, adminDir, commonDir);
  } catch {
    // verified below
  }

  // Report success only if both the directory and the registration are gone.
  const dirLeft = fs.existsSync(wt.path) || isLinkPath(wt.path);
  const regLeft = listWorktrees().some((w) => lexicalPath(w.path) === lexicalPath(wt.path));
  if (dirLeft || regLeft) {
    fail([
      `Error: worktree '${branch}' was not fully removed:` +
        (dirLeft ? `\n  - directory still exists: ${wt.path}` : "") +
        (regLeft ? `\n  - git still lists it (see 'git worktree list')` : ""),
      `Re-run '${rerunCmd}' to finish; it checks what is left again before deleting anything.`,
    ]);
  }

  if (config.ports.enabled) deallocatePort(branch);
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
