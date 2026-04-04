import { Command } from "commander";
import { createCommand } from "./commands/create.js";
import { listCommand } from "./commands/list.js";
import { removeCommand } from "./commands/remove.js";
import { mergeCommand } from "./commands/merge.js";
import {
  installHooksCommand,
  uninstallHooksCommand,
} from "./commands/install-hooks.js";

const program = new Command();

program
  .name("git-wt")
  .description("Cross-platform Git worktree manager for monorepos")
  .version("0.1.0");

program.addCommand(createCommand);
program.addCommand(listCommand);
program.addCommand(removeCommand);
program.addCommand(mergeCommand);
program.addCommand(installHooksCommand);
program.addCommand(uninstallHooksCommand);

program.parse();
