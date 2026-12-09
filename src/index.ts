import { Command } from "commander";
import { createCommand } from "./commands/create.js";
import { listCommand } from "./commands/list.js";
import { removeCommand } from "./commands/remove.js";
import { mergeCommand } from "./commands/merge.js";
import {
  installHooksCommand,
  uninstallHooksCommand,
} from "./commands/install-hooks.js";

const VERSION = process.env.GIT_WT_VERSION ?? "0.0.0";

const program = new Command();

program
  .name("git-wt")
  .description("Cross-platform Git worktree manager for monorepos")
  .version(VERSION);

program.addCommand(createCommand);
program.addCommand(listCommand);
program.addCommand(removeCommand);
program.addCommand(mergeCommand);
program.addCommand(installHooksCommand);
program.addCommand(uninstallHooksCommand);

program.parseAsync().catch((err: unknown) => {
  // Expected failures (UserError) and unexpected ones alike: a message, never a stack trace.
  const msg = err instanceof Error ? err.message : String(err);
  console.error(msg.startsWith("Error") ? msg : `Error: ${msg}`);
  process.exit(1);
});
