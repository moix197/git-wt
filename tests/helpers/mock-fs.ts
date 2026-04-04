import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface TempDirContext {
  root: string;
  cleanup: () => void;
}

/**
 * Create a temporary directory for testing.
 */
export function createTempDir(prefix = "git-wt-test-"): TempDirContext {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    root,
    cleanup: () => {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * Create a file structure from a record of relative paths to contents.
 */
export function createFileStructure(
  root: string,
  files: Record<string, string>,
): void {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relPath);
    const dir = path.dirname(fullPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(fullPath, content, "utf-8");
  }
}

/**
 * Create a directory structure (empty dirs).
 */
export function createDirs(root: string, dirs: string[]): void {
  for (const dir of dirs) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
}
