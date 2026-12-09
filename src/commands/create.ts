import path from "node:path";
import { Command } from "commander";
import { loadConfig, getRepoRoot } from "../core/config.js";
import { detectEnvironment } from "../core/detect.js";
import {
  createWorktree,
  addExistingBranch,
  saveWorktreeMeta,
  recordBase,
  sanitizeBranchForDir,
} from "../core/worktree.js";
import { applyFileRules } from "../core/files.js";
import {
  allocatePort,
  rewritePortsInWorktree,
  applyUniqueEnvVars,
} from "../core/ports.js";
import { runHooks } from "../core/hooks.js";
import { exec } from "../platform/shell.js";

export const createCommand = new Command("create")
  .description("Create a new worktree for a branch")
  .argument("<branch>", "Branch name to create")
  .requiredOption("--from <ref>", "Branch, tag, or commit to start from")
  .option("--local", "Resolve --from as a local ref")
  .option("--remote", "Fetch --from from origin first")
  .option("--port <number>", "Manual port override", parseInt)
  .action(async (branch: string, opts) => {
    // Validate --local / --remote
    if (!opts.local && !opts.remote) {
      console.error(
        "Error: You must specify either --local or --remote.\n\n" +
          "Examples:\n" +
          `  git-wt create ${branch} --from main --local     # branch from local main\n` +
          `  git-wt create ${branch} --from main --remote    # fetch origin/main first\n`,
      );
      process.exit(1);
    }

    if (opts.local && opts.remote) {
      console.error("Error: --local and --remote are mutually exclusive.");
      process.exit(1);
    }

    const repoRoot = getRepoRoot();
    const config = loadConfig(repoRoot);
    const env = detectEnvironment(repoRoot);

    // Resolve start ref
    let startRef: string;
    if (opts.remote) {
      console.log(`Fetching origin/${opts.from}...`);
      exec("git", ["fetch", "origin", opts.from]);
      startRef = `origin/${opts.from}`;
    } else {
      startRef = opts.from;
    }

    // Resolve worktree path
    const repoName = path.basename(repoRoot);
    const sanitizedBranch = sanitizeBranchForDir(branch);
    const worktreeDir = config.worktreeDir
      .replace("{repo}", repoName)
      .replace("{branch}", sanitizedBranch);
    const worktreePath = path.resolve(repoRoot, worktreeDir);

    // Create worktree
    console.log(`Creating worktree at ${worktreePath}...`);
    const existedBefore = branchExists(branch);
    let created = false;
    try {
      createWorktree(worktreePath, branch, startRef);
      created = true;
    } catch {
      // Branch might already exist — try adding without -b
      console.log(`Branch '${branch}' may already exist, trying to attach...`);
      addExistingBranch(worktreePath, branch);
    }
    // Also when `worktree add -b` created the branch but failed afterwards
    // (e.g. its retry hit "already exists") and the attach fallback took over:
    // the branch is still this invocation's, from --from.
    if (created || (!existedBefore && !baseRecorded(branch))) {
      // Remember the base so `remove` can verify the branch was merged into it.
      try {
        recordBase(branch, opts.from);
      } catch {
        console.warn(
          `Warning: could not record the base branch in git config (branch.${branch}.gitwt-base); ` +
            `'remove' will fall back to the stored metadata or the default branch.`,
        );
      }
    }

    // Apply file strategies
    console.log("Applying file rules...");
    applyFileRules(config.files, repoRoot, worktreePath);

    // Port allocation
    if (config.ports.enabled) {
      const offset = allocatePort(branch, config.ports, opts.port);
      rewritePortsInWorktree(worktreePath, offset, config.ports);
      const port = config.ports.basePort + offset * config.ports.increment;
      console.log(`Allocated port: ${port}`);
    }

    // Apply per-worktree unique env vars (e.g. COMPOSE_PROJECT_NAME)
    const hookContext = {
      packageManager: env.packageManager,
      repo: repoName,
      branch: sanitizedBranch,
    };
    if (Object.keys(config.env.unique).length > 0) {
      console.log("Writing unique env vars...");
      applyUniqueEnvVars(worktreePath, config.env.unique, hookContext);
    }

    // Save metadata
    saveWorktreeMeta({
      branch,
      from: opts.from,
      location: opts.remote ? "remote" : "local",
      path: worktreePath,
      createdAt: new Date().toISOString(),
    });

    // Run postCreate hooks
    if (config.postCreate.length > 0) {
      console.log("Running post-create hooks...");
      runHooks(config.postCreate, worktreePath, hookContext);
    }

    console.log(`\nWorktree created successfully!`);
    console.log(`  Branch: ${branch}`);
    console.log(`  From:   ${startRef}`);
    console.log(`  Path:   ${worktreePath}`);
  });

function branchExists(branch: string): boolean {
  try {
    exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

function baseRecorded(branch: string): boolean {
  try {
    return exec("git", ["config", "--get", `branch.${branch}.gitwt-base`]) !== "";
  } catch {
    return false;
  }
}
