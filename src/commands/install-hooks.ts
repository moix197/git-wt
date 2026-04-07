import { Command } from "commander";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const GIT_WT_MARKER = "git-wt-managed";

const GIT_WT_INSTRUCTIONS = `[${GIT_WT_MARKER}] git-wt — worktree manager for monorepos.

Commands available:
- git-wt create <branch> --from <ref> --local|--remote [--port <number>] — create a new worktree
- git-wt list — list all worktrees with ports and metadata
- git-wt merge <branch> [--into <target>] [--pull] [--remove] — merge a worktree branch back
- git-wt remove <branch> [--force] [--delete-branch] — safely remove a worktree

Behavior:
- When the user asks to work on a new feature/branch, ask if they want to create a git worktree using git-wt. If yes, propose the git-wt create command with appropriate --from and --local/--remote flags. Always let the user confirm before running.
- Both --from and --local/--remote flags are required for git-wt create. Never omit them.
- If the repo's .git-wt.json defines env.unique (e.g. COMPOSE_PROJECT_NAME) or preRemove hooks, git-wt applies them automatically on create/remove. No manual docker-compose commands are needed from you for isolation or cleanup.
- When work is complete and tests pass, ask if the user wants to merge the worktree back via git-wt merge. Use --pull if the target branch may be behind origin.
- After a successful merge, ask if they want to remove the worktree. Prefer git-wt merge <branch> --remove (merges, removes the worktree, and deletes the branch in one step). For standalone removal of an already-merged worktree, use git-wt remove <branch> --delete-branch.
- If git-wt merge reports conflicts, resolve them inside the worktree directory it points to, commit the resolution, then re-run the same git-wt merge command. Do not switch to the target branch manually to fix conflicts.
- Never create, merge, or remove worktrees silently — always ask first.`;

function getClaudeSettingsPath(): string {
  return join(homedir(), ".claude", "settings.json");
}

function loadSettings(settingsPath: string): Record<string, unknown> {
  if (!existsSync(settingsPath)) {
    return {};
  }
  const content = readFileSync(settingsPath, "utf-8");
  return JSON.parse(content) as Record<string, unknown>;
}

function saveSettings(
  settingsPath: string,
  settings: Record<string, unknown>,
): void {
  const dir = join(settingsPath, "..");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf-8");
}

/**
 * Strip the git-wt block from a customInstructions string. Returns the
 * remaining content (trimmed of leading/trailing newlines) or empty string
 * if the block was the only content. Returns the original string unchanged
 * if no marker is present.
 */
function stripGitWtBlock(existing: string): string {
  if (!existing.includes(GIT_WT_MARKER)) return existing;
  const markerStart = existing.indexOf(`[${GIT_WT_MARKER}]`);
  const before = existing.substring(0, markerStart);
  const afterMarker = existing.substring(markerStart);
  const blockEnd = afterMarker.search(/\n\n\[/);
  const after = blockEnd === -1 ? "" : afterMarker.substring(blockEnd + 2);
  return (before + after).replace(/^\n+|\n+$/g, "");
}

export function installHooks(settingsPath?: string): void {
  const path = settingsPath ?? getClaudeSettingsPath();
  const settings = loadSettings(path);

  const existing = (settings["customInstructions"] as string) ?? "";
  const hadExistingBlock = existing.includes(GIT_WT_MARKER);

  // If a git-wt block already exists, check whether it's already up to date.
  // Otherwise, strip it so we can re-insert the latest version.
  if (hadExistingBlock && existing.includes(GIT_WT_INSTRUCTIONS)) {
    console.log("git-wt hooks are already up to date in Claude Code settings.");
    return;
  }

  const cleaned = stripGitWtBlock(existing);
  const updated = cleaned
    ? cleaned + "\n\n" + GIT_WT_INSTRUCTIONS
    : GIT_WT_INSTRUCTIONS;

  settings["customInstructions"] = updated;
  saveSettings(path, settings);
  if (hadExistingBlock) {
    console.log("git-wt hooks updated in Claude Code settings.");
  } else {
    console.log("git-wt hooks installed in Claude Code settings.");
  }
  console.log(`Settings file: ${path}`);
}

export function uninstallHooks(settingsPath?: string): void {
  const path = settingsPath ?? getClaudeSettingsPath();

  if (!existsSync(path)) {
    console.log("No Claude Code settings file found. Nothing to uninstall.");
    return;
  }

  const settings = loadSettings(path);
  const existing = (settings["customInstructions"] as string) ?? "";

  if (!existing.includes(GIT_WT_MARKER)) {
    console.log("git-wt hooks are not installed. Nothing to remove.");
    return;
  }

  const updated = stripGitWtBlock(existing);

  if (updated) {
    settings["customInstructions"] = updated;
  } else {
    delete settings["customInstructions"];
  }

  saveSettings(path, settings);
  console.log("git-wt hooks removed from Claude Code settings.");
}

export const installHooksCommand = new Command("install-hooks")
  .description(
    "Install git-wt integration hooks into Claude Code settings",
  )
  .action(() => {
    installHooks();
  });

export const uninstallHooksCommand = new Command("uninstall-hooks")
  .description(
    "Remove git-wt integration hooks from Claude Code settings",
  )
  .action(() => {
    uninstallHooks();
  });
