import { Command } from "commander";
import { listWorktrees, loadMeta } from "../core/worktree.js";
import { loadPortStore } from "../core/ports.js";

export const listCommand = new Command("list")
  .description("List all worktrees with metadata")
  .action(() => {
    const worktrees = listWorktrees();
    const meta = loadMeta();
    const ports = loadPortStore();

    if (worktrees.length === 0) {
      console.log("No worktrees found.");
      return;
    }

    // Header
    console.log(
      padRight("BRANCH", 30) +
        padRight("PATH", 50) +
        padRight("PORT", 10) +
        padRight("FROM", 20),
    );
    console.log("-".repeat(110));

    for (const wt of worktrees) {
      const branchName = wt.branch ?? (wt.bare ? "(bare)" : "(detached)");
      const wtMeta = wt.branch ? meta.worktrees[wt.branch] : undefined;
      const portInfo = wt.branch ? ports.allocations[wt.branch] : undefined;

      const portDisplay = portInfo ? String(3000 + portInfo.offset * 100) : "-";
      const fromDisplay = wtMeta ? `${wtMeta.from} (${wtMeta.location})` : "-";

      console.log(
        padRight(branchName, 30) +
          padRight(wt.path, 50) +
          padRight(portDisplay, 10) +
          padRight(fromDisplay, 20),
      );
    }
  });

function padRight(str: string, len: number): string {
  return str.length >= len ? str + " " : str + " ".repeat(len - str.length);
}
