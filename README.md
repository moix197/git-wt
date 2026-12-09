# git-wt

Cross-platform Git worktree manager for monorepos. Handles `.env` files, port allocation, symlinks, and safe cleanup — especially on Windows where NTFS junctions make naive deletion dangerous.

## Installation

```bash
npm install -g @cl_moises/git-wt
# or
pnpm add -g @cl_moises/git-wt
```

The package is `@cl_moises/git-wt`; the installed binary is `git-wt`.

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

Every command refuses to run (exit code 1, nothing done) when any of `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_NAMESPACE` or `GIT_PREFIX` is set, and names the ones it found. git sets these for hooks, and some wrappers export them; they would point every git command git-wt runs at another repository or index (an inherited `GIT_INDEX_FILE` would make `create` overwrite the main checkout's index). Run git-wt from a plain shell, not from inside a git hook, or unset them first. `--help` and `--version` still work.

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
2. Applies the file rules: copies `.env` files, links `.vscode/`, `.claude/` and `CLAUDE.md` from the main checkout — but only paths that are **not tracked** in the worktree, and a link only for a path that is **gitignored in the main checkout** and **never tracked by any commit** (on any ref or reflog) (see [Configuration](#configuration))
3. Allocates a unique port and rewrites `PORT`/`WS_PORT` in `.env`
4. Writes any configured unique env vars (e.g. `COMPOSE_PROJECT_NAME`) — see [Docker / Compose isolation](#docker--compose-isolation)
5. Runs `{pm} install` (detected package manager)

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

### `git-wt remove <branch> [--force] [-y|--yes] [--delete-branch]`

Safely remove a worktree. It **refuses** (exit code 1, nothing deleted) when:

- the worktree has uncommitted changes, including untracked files (anything inside a symlinked/junctioned directory does not count: it belongs to the link target, which is never touched; `symlink` rules only ever link paths that the main checkout ignores and no existing commit tracks, so no tracked file of the worktree lives in a link target),
- the worktree has initialised submodules: git keeps a worktree's submodule repositories inside its registration (`.git/worktrees/<id>/modules/<name>`), which removal deletes, so submodule commits that were not pushed would be lost. Push them first, then use `--force` (`git worktree remove` refuses such worktrees too),
- the worktree's `.git` file points at its registration but git cannot read it, so its changes cannot be checked,
- the worktree is locked (`git worktree lock`), or
- the branch has commits that are not merged into its base branch.

`--force` overrides those checks. It never overrides these, which always refuse and leave everything alone:

- removing the main worktree (the repository's own checkout, also inside a submodule or with a separate git dir), or any directory that contains the repository's git directory;
- **a directory at the worktree's path that is not this worktree**: it has a `.git` that belongs to another repository (say, a clone made at a stale worktree path) or to a different worktree. The path only counts as the worktree when git reports this repository's common dir for it and its git dir is the `.git/worktrees/<id>` entry registered for that path. The registration is stale; to drop it, move the directory elsewhere and run `git worktree prune` (prune keeps the entry while a `.git` exists at the path);
- a worktree that contains other registered worktrees (for example a `.worktrees/` layout inside it), or whose directory is the same one another registered worktree resolves to: they are named in the message; remove or move them first;
- **a worktree path reached through a link**: if any parent directory of the registered path is a junction/symlink, the path may lead into another worktree's directory or out of the repository, so nothing is touched. Check where it leads, delete it by hand if it really is this worktree, then `git worktree prune`;
- **a directory with no `.git` at all**, unless it is this worktree's own interrupted removal (see below). Such a directory is not recognisably this worktree (it may be something created at a stale path). Delete it by hand if it is a leftover, or move it elsewhere, then run `git worktree prune`.

If the directory is already gone, only its registration is dropped. If the registered path is itself a junction/symlink (pointing somewhere else), only that link is unlinked and this registration dropped; whatever it points at is never deleted, and `preRemove` hooks are not run there.

Each registration is identified by its path as written, without following links (8.3 short names, case and separators do not matter): an entry whose path reaches another worktree's directory through a junction can never be mistaken for that worktree, and dropping a registration only ever deletes that entry's own `.git/worktrees/<id>` directory.

**What gets deleted:** everything in the worktree directory, **including gitignored files** such as build output, caches or a copied `.env`, and the worktree's registration (with any submodule repositories in it, see above). Ignored files are not counted as "uncommitted changes", so `remove --yes` deletes them without asking; keep anything you need outside the worktree or in a linked directory. Linked directories (junctions/symlinks created by `symlink` rules, or your own) are only **unlinked** by `remove`: their targets and contents are never deleted. (This is about `git-wt remove`; for git commands you run inside the worktree see [when a `symlink` rule links](#configuration) and [linked directories are shared, not protected](#linked-directories-are-shared-not-protected).)

The base is the `--from` ref recorded at create time (`git config branch.<name>.gitwt-base`). For worktrees created before that existed it falls back to the stored metadata, then the config `baseBranch`, then `origin/HEAD`, then `main`/`master`. A branch with no new commits counts as merged. `--force` bypasses the overridable checks.

Removal order: every `node_modules` (root and nested) is deleted directly, remaining junctions/symlinks are unlinked (never followed; a link target is never deleted or emptied), then the directory and the git worktree registration are removed. Only this worktree's registration is dropped (its own `.git/worktrees/<id>` entry, found by path as described above; `git worktree remove` is not used because it matches entries by resolved path); other stale registrations are left for you (`git worktree prune` would drop them all). Runs any configured `preRemove` hooks first (in a verified worktree only; not again when resuming an interrupted removal). Success is reported only after checking that both the directory and the registration are gone.

If deletion fails part-way (on Windows typically `EBUSY`/`EPERM` because an editor, terminal or dev server holds a file or directory), `remove` exits 1 with the error and no stack trace. Part of the worktree may already be gone; link targets are untouched. Close the program holding it and re-run the same command (it prints it). The re-run checks the worktree again: if the worktree is refused as having uncommitted changes because the removal was interrupted part-way (files it had already deleted show as deleted), check the list it prints — `--force` discards whatever is left in the worktree, including anything added since the first attempt.

When the `.git` file itself was already deleted, git can no longer describe the remains. For that case, once every check has passed and just before deleting anything, `remove` writes a marker file `gitwt-removing` into the worktree's own `.git/worktrees/<id>` directory; it disappears with the registration on success. The marker is honoured **only** for remains without a usable `.git`: then `remove <branch> --force` finishes the job; without `--force` it refuses and prints that command. If the worktree is still intact (git can read it, e.g. the failure happened before `.git` was reached, or the worktree was moved with `git worktree move`), the marker is ignored and cleared and the normal checks run — `--force` then means what it always means. The identity checks above (foreign `.git`, links, nested worktrees) still apply on a re-run. Without a marker, a directory with no `.git` is never deleted, `--force` included.

```bash
# Interactive confirmation (only when stdin is a TTY)
git-wt remove my-feature

# Skip the confirmation prompt only; safety checks still apply
git-wt remove my-feature --yes

# Discard uncommitted / unmerged work and skip everything
git-wt remove my-feature --force

# Also delete the branch ref after removing the worktree
git-wt remove my-feature --delete-branch
```

`--delete-branch` uses `git branch -d`, which refuses a branch that is not merged into its upstream (or, without one, into `HEAD`). After `create --remote` the branch has an upstream (the remote branch it started from), so the branch can be left behind with a `Could not delete branch` warning even though the worktree was removed and the work is merged into its base. That is safe; check it is merged and delete it by hand (`git branch -D <branch>`). The same applies to the branch deletion of `merge --remove`.

If stdin is not a TTY (CI, scripts, Claude Code sessions) the prompt is skipped automatically, as with `--yes`. Running `remove` from inside the worktree being removed is refused with an error (the directory is in use, notably on Windows); run it from the main checkout or any other directory.

`merge` checks the feature worktree the same way as `remove`: if the directory at its path is not this repository's worktree for that branch, it runs no git command there and exits 1. The target worktree (where `--pull` and the fast-forward run) must be the main checkout or pass the same check, and immediately before every git command that changes a checkout, `merge` verifies that git resolves that directory to itself, in this repository, with the expected branch checked out. Otherwise (for example a target worktree whose `.git` is missing, where `git -C` would silently act on the parent repository) it refuses and changes nothing more. This is a check made just before each command, not a lock: a directory replaced in the moment between the check and the git command is not detected.

`git-wt merge --remove` removes the worktree (and branch) after a successful merge; the clean/merged checks still apply. `merge` itself never prompts. If you run it from inside the feature worktree, the merge still happens and exits 0, but removal is skipped with a message telling you to run `git-wt remove <branch> --delete-branch` from the main checkout.

All commands work from the main checkout, from a linked worktree, or from any subdirectory of either. Config, file-rule sources and `worktreeDir` are always resolved relative to the main checkout, which is also located correctly inside a submodule. Exceptions: bare repositories are not supported, and with `git init --separate-git-dir` the main checkout cannot be located from a linked worktree, so run `create`/`remove` from the main checkout there.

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

  // File handling rules. If you set "files" it FULLY REPLACES the defaults
  // (no merging) - the defaults also symlink CLAUDE.md and .claude.
  // Use [] for no rules. Rules only apply to paths that are NOT tracked in
  // the new worktree (checked with `git ls-files`): a match that is tracked
  // (or contains tracked files) is skipped with a warning, for "copy" and
  // "symlink" alike, and the worktree keeps its own checked-out copy. Linking
  // a tracked path would let git commands in the worktree (checkout, stash,
  // clean, commit -a) act on the main checkout's files; copying one would
  // make the fresh worktree dirty.
  // A "symlink" rule (e.g. "data" or the nested ".suite/verified") creates a
  // junction (Windows) / symlink to the main checkout's file or directory,
  // creating parent dirs as needed, ONLY when all of these hold:
  //   1. it is not tracked in the worktree now (above);
  //   2. it is gitignored in the MAIN checkout (e.g. "data/" in .gitignore
  //      there). What the new worktree's branch ignores does not count: the
  //      worktree may later check out any other branch. git for Windows
  //      reads and writes through a junction as if it were a plain
  //      directory, so a link to a non-ignored path would let `git add -A`
  //      stage the main checkout's files and `reset --hard`, `stash` or a
  //      checkout delete them;
  //   3. no commit in the repository's history has ever tracked anything at
  //      or under the path, and none has tracked one of its parent
  //      directories (e.g. ".suite" for ".suite/verified") as a file,
  //      symlink or submodule. "History" is every commit reachable from any
  //      ref (branches, tags, refs/stash, every worktree's HEAD) or from any
  //      reflog (every worktree's HEAD reflog, so also commits that were
  //      reset away, and every stash entry, not only the latest):
  //      `git rev-list --all --reflog --full-history`. A checkout, reset,
  //      rebase, bisect or `git-wt merge` to such a commit would write into
  //      or delete the main checkout's copy through the link;
  //   4. no version of a .gitignore that applies to the path (the root one,
  //      or one in a parent directory such as ".suite/.gitignore", any case)
  //      in any commit of that history can re-include it: a `!` pattern
  //      such as `!data/`, or a whitelist (`*`, `!*/`). .gitignore files
  //      outrank info/exclude (below), so on such a commit the linked
  //      content would be untracked, not ignored, and `add -A` + `reset
  //      --hard` or `stash -u` would delete it in the main checkout. Each
  //      version containing a `!` is evaluated with real git (`check-ignore`
  //      in a scratch repository); negations that cannot match the path
  //      itself (`!.env.example`, `!src/keep.txt`, `!*.json` when `*`
  //      already excludes the whole directory) do not block.
  // Otherwise nothing is created and one line is printed, e.g.
  //   Skipping 'data' (symlink): it is not gitignored in the main checkout,
  //   so it was not linked (...). Add it to .gitignore in the main checkout
  //   to share it.
  //   Skipping 'data' (symlink): commit 1a2b3c4 tracks it (or something
  //   under it), so it was not linked: ...
  //   Skipping '.suite/verified' (symlink): commit 1a2b3c4 adds, changes or
  //   removes '.suite' as a file (not a directory), so it was not linked: ...
  //   Skipping 'data' (symlink): commit 1a2b3c4 has a version of
  //   '.gitignore' that can re-include it (a '!' pattern), so it was not
  //   linked: ...
  // If git cannot answer any of these checks, the rule is skipped as well.
  // Whenever a link is created, an exact `/path` line (e.g. `/data`) is
  // added to .git/info/exclude, once. That file is shared by the main
  // checkout and every worktree, so the path stays ignored on branches
  // whose .gitignore does not mention it, such as older branches. It does
  // not win over a .gitignore that re-includes the path: check 4 makes sure
  // no commit that existed at create has one, but a negation committed (or
  // fetched) later is not guarded. So a worktree on such a branch will not
  // show untracked files under that path as dirty (and `git-wt remove`
  // will not count them). As the line is only
  // written for a path the main checkout already ignores, it hides nothing
  // there that was not hidden before. Whether the link really is ignored is
  // checked with `git check-ignore` after it is created; if not, or if the
  // exclude line cannot be confirmed present (written or already there, for
  // any reason, a failing git call included), the link alone is removed again (never
  // anything through it) and the rule skipped with a warning.
  // Patterns must name something inside the checkout: ".", "x/..", "..",
  // and absolute paths are skipped with a warning. Nothing named ".git" (in
  // any case, at any depth) is ever copied, linked or replaced: such patterns
  // are skipped, and wildcard matches such as ".*" skip ".git". A rule whose destination
  // lies under a directory an earlier rule already linked (e.g. "apps" then
  // "apps/*/data" or "apps/*/.env") is skipped with a warning: that content
  // is already shared through the parent link, and writing it would modify
  // the main checkout. A copy never writes through a link.
  "files": [
    { "pattern": ".env", "strategy": "copy" },
    { "pattern": ".env.*", "strategy": "copy" },
    { "pattern": "apps/*/.env*", "strategy": "copy" },
    { "pattern": ".vscode", "strategy": "symlink" }
  ],

  // Fallback base branch for `remove`'s merged check (worktrees without a recorded base)
  "baseBranch": "main",

  // Port auto-assignment. Use "ports": false (or { "enabled": false }) to disable entirely:
  // no .env rewriting, `list` shows no ports and `remove` leaves the ports file alone.
  "ports": {
    "enabled": true,
    "basePort": 3000,
    "increment": 100,
    "envVars": ["PORT", "WS_PORT"],
    // Vars whose value embeds a port inside a URL (e.g. http://localhost:4001).
    // The :<port> segment is bumped by the same offset; scheme + path preserved.
    "urlEnvVars": ["REALTIME_URL", "NEXT_PUBLIC_REALTIME_WS_URL"]
  },

  // Per-worktree unique env vars written to .env files.
  // Templates support {repo} and {branch}. Defaults to {} (nothing written).
  // Opt in for things like COMPOSE_PROJECT_NAME — see "Docker / Compose isolation".
  "env": {
    "unique": {}
  },

  // Commands to run after creating a worktree (cwd = worktree path).
  // Tokens: {pm} (package manager), {repo}, {branch}
  "postCreate": ["{pm} install"],

  // Commands to run before removing a worktree (cwd = worktree path).
  // Same tokens as postCreate. Defaults to [].
  "preRemove": []
}
```

### Defaults (zero-config)

**Behaviour change:** earlier versions replaced a tracked `.vscode/`, `.claude/` or `CLAUDE.md` in the new worktree with a link to the main checkout. Now every rule skips paths that are tracked in the worktree (with a warning), so in repositories that commit those, each worktree keeps its own checked-out copy and nothing is shared. A `copy` rule over a tracked path (e.g. a committed `.env.example` matched by `.env.*`) is skipped the same way; untracked paths are still copied as before.

**Behaviour change:** `.claude/`, `.vscode/` and `CLAUDE.md` (and any path of your own `symlink` rules) are now linked **only when the main checkout gitignores them, no commit (on any ref or reflog) ever tracked them or a parent directory of them as a file, and no version of an applicable `.gitignore` in those commits can re-include them**. Earlier versions also linked them when they were merely untracked; an untracked, non-ignored `.claude/` or `.vscode/` is now skipped with a warning, and the worktree has none. Add the path to `.gitignore` in the main checkout to share it. (On Windows without Developer Mode, a file such as `CLAUDE.md` that cannot be symlinked is copied instead, under the same conditions.)

| What | Strategy | Why |
|------|----------|-----|
| `.env` (root) | **copy** | Secrets + port values; each worktree gets its own |
| `.env.*` (root) | **copy** | Catches `.env.local`, `.env.docker`, etc. |
| `apps/*/.env*` | **copy** | Per-app env files in monorepo apps |
| `.vscode/` | **symlink** | IDE settings stay consistent across worktrees (only if ignored in the main checkout and never tracked) |
| `CLAUDE.md`, `.claude/` | **symlink** | Claude Code settings shared (only if ignored in the main checkout and never tracked; replace via your own `files` list) |
| `node_modules/` | **reinstall** | Lockfile makes it deterministic; symlinks would break hoisting |
| `.turbo/`, `.next/` | **ignore** | Auto-regenerated on first run |

### Linked directories are shared, not protected

A linked directory is the main checkout's directory. The rules above do not keep every git operation off linked content. What is checked, once, at `create`: that the main checkout ignores the path, and that no commit already in the history (all refs and all reflogs, see above) tracks the path or anything under it, tracks one of its parent directories as a file, or has a version of the root `.gitignore` or of a `.gitignore` in one of its parent directories that can re-include the path (a `!` pattern that matches it, which outranks the `info/exclude` line). Given that, and the `info/exclude` line, ordinary staging, commits, checkouts, resets, stashes and merges in the worktree, to commits that existed at `create`, leave the linked content alone. What is not checked: commits created later (in any worktree, or fetched) that track something under the path or a parent of it as a file, or whose `.gitignore` re-includes the path (e.g. adds `!data/`, or a whitelist with `!*/`), and a later checkout, reset, merge or stash to them; an untracked `.gitignore` with such a negation written into a worktree; any `git add -f`/`--force` whose pathspec covers the link, including `git add -f .`, `git add -fA` or `git add -f *` at the worktree root (it stages the main checkout's files through the link; once that is committed, checking out or resetting to a commit before it deletes them from the main checkout through the link, and if such a commit is merged into a branch another worktree uses, for example `main`, every worktree that links the path is exposed the same way on any later checkout or reset to a commit before it); and anything that acts on the content inside the link, which acts on the main checkout's copy and on every other worktree that links it. That includes editing or deleting files there, build tools writing into it, `git clean -fdx -- data/sub` (or `-x` on any path under the link), and `git clean` run with the current directory inside the linked directory. Removing the `info/exclude` line, or the main checkout's ignore rule, is not detected either. `git stash -a` followed by `git stash pop` (or `apply`) in a worktree replaces the link with a private copy of the content (the main checkout's files stay); while the stash entry exists (before the pop, or after `apply`, which keeps it), it tracks the path and blocks linking that path in later worktrees until it is dropped. Never move or rename a directory that contains a link (e.g. `git mv .suite .suite2`, or a plain move in Explorer, when `.suite/verified` is linked and `.suite` is tracked): the `info/exclude` line is anchored to the original path (`/.suite/verified`), so the junction at its new place is no longer ignored, and an `add -A`, commit and `checkout HEAD~1` afterwards delete the main checkout's `.suite/verified` content through it. Link only directories whose sharing is the point, such as caches or local settings, and keep anything you cannot afford to lose out of them.

Known limits, not handled:

- **Volume mount points** inside a worktree (a directory where another volume is mounted) are not detected as links: `remove` deletes through them like ordinary directories. Do not mount volumes inside a worktree.
- **8.3 short names in history.** The history checks compare paths by their long names (any case). A commit whose tree spells the linked path or one of its parents with an 8.3 short-name alias (e.g. `NODE_M~1` for `node_modules`) is not recognised by them. Producing such a commit requires crafting it by hand (`git add` records the names as given).
- **Concurrent readers of `info/exclude`.** The exclude file is replaced by writing a temporary file and renaming it over the old one. A git process that reads it at that very instant (in the main checkout or another worktree) may find it missing and read no exclude lines at all, so for that one command a link is ignored only if a .gitignore ignores it too. Avoid running git in other worktrees while `git-wt create` adds links.
- **Stale-lock takeover** (the `.lock` files that serialise updates of `git-wt-meta.json`, `git-wt-ports.json` and `.git/info/exclude`, taken over after 60 seconds) has a narrow window when several processes find the same stale lock at once: two of them can end up in the critical section together. The worst case is a lost entry in the meta file (or in the ports file, so a port offset could be handed out twice) or a lost line in the exclude file; the files are always replaced atomically, so they are never left half-written.

## How Ports Work

Each worktree gets a unique port offset. The base port (default 3000) is incremented by 100 per worktree:

```
Main worktree:    PORT=3000   WS_PORT=4001
Worktree 1:       PORT=3100   WS_PORT=4101
Worktree 2:       PORT=3200   WS_PORT=4201
```

Port state is stored in `.git/git-wt-ports.json` (shared across worktrees, never committed). Use `--port` to override the auto-assigned value. It and `.git/git-wt-meta.json` are updated under a lock file (`<name>.lock`) and written atomically, so parallel `create`/`remove` runs do not lose entries. A lock older than 60 seconds is treated as left over from a killed process and taken over: it is first renamed to a unique name, so when several waiters see the same stale lock only one takes it over, and a process only ever deletes its own lock.

Port and `env.unique` rewriting only touch the worktree's own `.env` and `apps/*/.env*` files. A file reached through a link (the file itself, `apps`, or `apps/<name>` linked by a `symlink` rule) belongs to the link target, usually the main checkout, and is skipped with a notice.

Only env vars listed in `ports.envVars` are rewritten. Shared services (e.g., Redis on 6379) are left untouched.

`envVars` only matches bare-integer values (`WS_PORT=4001`). For a port embedded in a URL (`REALTIME_URL=http://localhost:4001`), list the var under `ports.urlEnvVars` instead — git-wt bumps the `:<port>` segment by the same offset, preserving the scheme and any trailing path:

```
Main worktree:    REALTIME_URL=http://localhost:4001
Worktree 1:       REALTIME_URL=http://localhost:4101
```

**Caveat:** don't add app/OAuth callback URLs (`BASE_URL`, `NEXTAUTH_URL`, `GMAIL_REDIRECT_URI`, …) to `urlEnvVars` — those ports are registered as redirect URIs with external providers, so bumping them breaks the OAuth flow inside the worktree.

## Docker / Compose isolation

If your project uses `docker compose` for local dev, sibling worktrees will collide by default — they'll share the same containers, networks, and named volumes (because compose derives the project name from the directory or a hardcoded `name:`). The result: two worktrees end up talking to the same Redis instance, the same Postgres data, the same network, and stopping one tears down the other.

The fix is to give each worktree a unique `COMPOSE_PROJECT_NAME` and clean up its containers when the worktree is removed. `git-wt` doesn't run `docker` itself — it just provides the two extension points you need:

```json
{
  "env": {
    "unique": {
      "COMPOSE_PROJECT_NAME": "{repo}-{branch}"
    }
  },
  "preRemove": [
    "docker compose -p {repo}-{branch} down -v"
  ]
}
```

With this config:
- On `git-wt create`, `COMPOSE_PROJECT_NAME=<repo>-<branch>` is written into the worktree's `.env`. When you run `docker compose up` from inside the worktree, compose picks it up automatically and namespaces all containers/networks/volumes.
- On `git-wt remove`, the `preRemove` hook tears down the worktree's compose project (`-v` also drops its volumes), leaving the main repo's containers and state untouched.

**Prerequisite**: `docker compose` only honors `COMPOSE_PROJECT_NAME` if your compose file does NOT have an explicit top-level `name:` field. A hardcoded `name: myapp` overrides the env var. If your compose file has one, either remove it or change it to `name: ${COMPOSE_PROJECT_NAME:-myapp}` so it falls back when the var isn't set.

This pattern isn't docker-specific. The same `env.unique` + `preRemove` combo works for any tool that needs a unique project/namespace per worktree (k8s namespaces, podman, devcontainers, etc.).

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
