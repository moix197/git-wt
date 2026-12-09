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

/**
 * Variables that point git at another repository, index or object store. git
 * sets them for hooks; inherited here they redirect every git call git-wt
 * makes (an inherited GIT_INDEX_FILE made `create` overwrite main's index).
 */
const REDIRECTING_GIT_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];

// Before any command runs (not for --help/--version): refuse, never unset them silently.
program.hook("preAction", () => {
  const found = REDIRECTING_GIT_ENV.filter((k) => process.env[k] !== undefined);
  if (found.length > 0) {
    throw new Error(
      `Error: git-wt refuses to run with a redirected git environment: ${found.join(", ")} ${found.length === 1 ? "is" : "are"} set. ` +
        `These variables point git at another repository, index or object store (git sets them for hooks, and some wrappers export them), ` +
        `so the commands git-wt runs could act on the wrong checkout or overwrite the main checkout's index. ` +
        `Nothing was done. Run git-wt from a shell without them (for example, not from inside a git hook), or unset them first.`,
    );
  }
});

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
