# git-wt

Cross-platform Git worktree manager for monorepos. Handles `.env` files, port allocation, symlinks, and safe cleanup — especially on Windows where NTFS junctions make naive deletion dangerous.

## Installation

```bash
npm install -g git-wt
```

## Quick Start

```bash
# Create a worktree branching from local develop
git-wt create my-feature --from develop --local

# See all worktrees with ports and metadata
git-wt list

# Merge back into the source branch
git-wt merge my-feature

# Remove the worktree safely
git-wt remove my-feature
```

## Commands

### `git-wt create <branch> --from <ref> --local|--remote [--port <number>]`

Create a new worktree. Both `--from` and `--local`/`--remote` are **required** — no implicit behavior.

```bash
# Branch from local develop
git-wt create my-feature --from develop --local

# Fetch origin/main first, then branch from it
git-wt create my-feature --from main --remote

# Branch from a specific commit
git-wt create my-feature --from abc123f --local

# Override the auto-assigned port
git-wt create my-feature --from develop --local --port 3500
```

What happens:
1. Creates the worktree at `../<repo>--<branch>/` (sibling directory)
2. Copies `.env` files, symlinks `.vscode/`
3. Allocates a unique port and rewrites `PORT`/`WS_PORT` in `.env`
4. Runs `{pm} install` (detected package manager)

### `git-wt list`

Show all worktrees with branch, path, port, and origin info.

```
BRANCH                        PATH                                              PORT      FROM
--------------------------------------------------------------------------------------------------------------
master                        C:/projects/my-app                                -         -
my-feature                    C:/projects/my-app--my-feature                    3100      develop (local)
```

### `git-wt merge <branch> [--into <target>] [--remove]`

Merge a worktree branch back into its source branch (the `--from` branch used during create).

```bash
# Merge into the source branch (develop)
git-wt merge my-feature

# Override: merge into main instead
git-wt merge my-feature --into main

# Merge and remove the worktree after
git-wt merge my-feature --remove
```

### `git-wt remove <branch> [--force]`

Safely remove a worktree. Unlinks all junctions/symlinks before recursive delete (critical on Windows).

```bash
# Interactive confirmation
git-wt remove my-feature

# Skip confirmation
git-wt remove my-feature --force
```

### `git-wt install-hooks`

Install git-wt integration into Claude Code. Adds custom instructions to `~/.claude/settings.json` so Claude knows about git-wt commands and will offer to create/merge worktrees when appropriate.

```bash
git-wt install-hooks
```

Claude will then:
- Ask if you want a new worktree when starting a feature/branch task
- Propose the full `git-wt create` command with flags for you to confirm
- Ask if you want to merge back via `git-wt merge` when work is done

Claude never creates or merges worktrees silently — it always asks first.

### `git-wt uninstall-hooks`

Remove git-wt integration from Claude Code settings.

```bash
git-wt uninstall-hooks
```

## Configuration

Create a `.git-wt.json` in your repo root to customize behavior. If no config exists, sensible defaults are used.

```jsonc
{
  // Where to place worktrees (relative to repo root)
  "worktreeDir": "../{repo}--{branch}",

  // File handling rules
  "files": [
    { "pattern": ".env", "strategy": "copy" },
    { "pattern": ".env.*", "strategy": "copy" },
    { "pattern": "apps/*/.env*", "strategy": "copy" },
    { "pattern": ".vscode", "strategy": "symlink" }
  ],

  // Port auto-assignment
  "ports": {
    "enabled": true,
    "basePort": 3000,
    "increment": 100,
    "envVars": ["PORT", "WS_PORT"]
  },

  // Commands to run after creating a worktree
  // {pm} expands to the detected package manager
  "postCreate": ["{pm} install"]
}
```

### Defaults (zero-config)

| What | Strategy | Why |
|------|----------|-----|
| `.env` (root) | **copy** | Secrets + port values; each worktree gets its own |
| `.env.*` (root) | **copy** | Catches `.env.local`, `.env.docker`, etc. |
| `apps/*/.env*` | **copy** | Per-app env files in monorepo apps |
| `.vscode/` | **symlink** | IDE settings stay consistent across worktrees |
| `node_modules/` | **reinstall** | Lockfile makes it deterministic; symlinks would break hoisting |
| `.turbo/`, `.next/` | **ignore** | Auto-regenerated on first run |

## How Ports Work

Each worktree gets a unique port offset. The base port (default 3000) is incremented by 100 per worktree:

```
Main worktree:    PORT=3000   WS_PORT=4001
Worktree 1:       PORT=3100   WS_PORT=4101
Worktree 2:       PORT=3200   WS_PORT=4201
```

Port state is stored in `.git/git-wt-ports.json` (shared across worktrees, never committed). Use `--port` to override the auto-assigned value.

Only env vars listed in `ports.envVars` are rewritten. Shared services (e.g., Redis on 6379) are left untouched.

## Claude Code Integration

Run `git-wt install-hooks` once after installing git-wt globally. This adds instructions to `~/.claude/settings.json` that make Claude aware of git-wt.

With hooks installed, Claude will:
1. **Before branching** — ask if you want to work in a new worktree, then propose `git-wt create <branch> --from <ref> --local|--remote`
2. **After work is done** — ask if you want to merge back, then propose `git-wt merge <branch>`

The instructions are appended to your existing `customInstructions` (nothing is overwritten). Run `git-wt uninstall-hooks` to remove them.

## Windows Safety

On Windows, `git-wt` uses NTFS junctions for directory symlinks (no admin privileges required). Before removing a worktree, all junctions and symlinks are unlinked first — preventing the recursive delete from following junctions into your main worktree's `node_modules` or other shared directories.

## Auto-Detection

`git-wt` auto-detects your environment:

- **Package manager**: checks lockfiles (`pnpm-lock.yaml` -> pnpm, `yarn.lock` -> yarn, `bun.lockb` -> bun, `package-lock.json` -> npm) and `package.json#packageManager`
- **Monorepo tool**: checks `turbo.json` -> Turborepo, `nx.json` -> Nx

## License

MIT
