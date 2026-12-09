import { Command } from "commander";
import { listWorktrees, loadMeta } from "../core/worktree.js";
import { loadPortStore } from "../core/ports.js";
import { loadConfig, getRepoRoot } from "../core/config.js";
import { DEFAULT_CONFIG } from "../constants.js";
import type { PortsConfig } from "../types.js";

export const listCommand = new Command("list")
  .description("List all worktrees with metadata")
  .action(() => {
    const worktrees = listWorktrees();
    const meta = loadMeta();
    let portsConfig: PortsConfig;
    try {
      portsConfig = loadConfig(getRepoRoot()).ports;
    } catch {
      portsConfig = DEFAULT_CONFIG.ports; // main checkout not locatable: show defaults
    }
    const ports = portsConfig.enabled ? loadPortStore() : { allocations: {} as Record<string, { offset: number }> };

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

      const portDisplay = portInfo
        ? String(portsConfig.basePort + portInfo.offset * portsConfig.increment)
        : "-";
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
