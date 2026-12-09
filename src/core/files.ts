import fs from "node:fs";
import path from "node:path";
import { safeSymlink } from "../platform/fs.js";
import { exec } from "../platform/shell.js";
import type { FileRule } from "../types.js";

/**
 * Expand a glob-like pattern into matching paths relative to repoRoot.
 * Supports simple patterns: "*.ext", "dir/*\/pattern", ".env.*"
 * Does NOT use a full glob library — handles the patterns from our config.
 */
export function expandPattern(pattern: string, repoRoot: string): string[] {
  const parts = pattern.split("/");
  return expandParts(parts, repoRoot, repoRoot);
}

function expandParts(parts: string[], currentDir: string, repoRoot: string): string[] {
  if (parts.length === 0) return [];

  const [first, ...rest] = parts;

  if (first.includes("*")) {
    // Wildcard segment — list directory and match
    if (!fs.existsSync(currentDir)) return [];
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    const regex = new RegExp(
      "^" + first.replace(/\./g, "\\.").replace(/\*/g, ".*") + "$",
    );

    const matches: string[] = [];
    for (const entry of entries) {
      if (regex.test(entry.name)) {
        const fullPath = path.join(currentDir, entry.name);
        if (rest.length === 0) {
          matches.push(fullPath);
        } else {
          matches.push(...expandParts(rest, fullPath, repoRoot));
        }
      }
    }
    return matches;
  }

  // Literal segment
  const fullPath = path.join(currentDir, first);
  if (rest.length === 0) {
    return fs.existsSync(fullPath) ? [fullPath] : [];
  }
  return expandParts(rest, fullPath, repoRoot);
}

/**
 * Verify that a resolved path stays within the repo root.
 * Rejects path traversal attacks from crafted configs.
 */
export function isPathSafe(resolvedPath: string, repoRoot: string): boolean {
  const normalizedPath = path.resolve(resolvedPath);
  const normalizedRoot = path.resolve(repoRoot);
  return normalizedPath.startsWith(normalizedRoot + path.sep) || normalizedPath === normalizedRoot;
}

/**
 * Apply file rules: copy or symlink files from main worktree to new worktree.
 */
export function applyFileRules(
  rules: FileRule[],
  repoRoot: string,
  worktreePath: string,
): void {
  for (const rule of rules) {
    const sources = expandPattern(rule.pattern, repoRoot);

    for (const source of sources) {
      if (!isPathSafe(source, repoRoot)) {
        console.warn(`Skipping unsafe path: ${source}`);
        continue;
      }

      // Compute relative path from repo root to get destination
      const relPath = path.relative(repoRoot, source);
      const dest = path.join(worktreePath, relPath);

      // Ensure parent dir exists
      const destDir = path.dirname(dest);
      if (!fs.existsSync(destDir)) {
        fs.mkdirSync(destDir, { recursive: true });
      }

      if (rule.strategy === "copy") {
        const stat = fs.statSync(source);
        if (stat.isDirectory()) {
          fs.cpSync(source, dest, { recursive: true });
        } else {
          fs.copyFileSync(source, dest);
        }
      } else if (rule.strategy === "symlink") {
        safeSymlink(source, dest);
        if (fs.statSync(source).isDirectory()) {
          ensureLinkIgnored(worktreePath, relPath);
        }
      }
    }
  }
}

/**
 * Make sure a directory link created in the worktree does not show up as
 * untracked. An ignore rule with a trailing slash (`data/`) only matches
 * directories and git may see a junction/symlink as a non-directory. If git
 * does not already ignore (or track) the path, append `/<path>` to the shared
 * `info/exclude` (it lives in the common dir, so it applies to ALL worktrees).
 * Idempotent. Returns true if the exclude file was modified.
 */
export function ensureLinkIgnored(worktreePath: string, relPath: string): boolean {
  const rel = relPath.split(path.sep).join("/");
  const git = (args: string[]) => exec("git", ["-C", worktreePath, ...args]);

  try {
    git(["check-ignore", "-q", "--", rel]);
    return false; // already ignored
  } catch {
    // exit 1 = not ignored; fall through
  }
  try {
    if (git(["ls-files", "--", rel])) return false; // tracked: not an untracked problem
  } catch {
    // ignore
  }

  let excludeFile: string;
  try {
    excludeFile = path.resolve(
      worktreePath,
      git(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]),
    );
  } catch {
    return false;
  }

  const line = `/${rel}`;
  const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, "utf-8") : "";
  if (existing.split(/\r?\n/).includes(line)) return false;

  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  const sep = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
  fs.writeFileSync(excludeFile, `${existing}${sep}${line}\n`, "utf-8");
  return true;
}
