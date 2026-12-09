import fs from "node:fs";
import path from "node:path";
import { getCommonDir } from "./config.js";
import { PORTS_FILENAME } from "../constants.js";
import type { PortStore, PortsConfig } from "../types.js";
import { readJson, updateJson } from "./store.js";
import { linkAtOrAbove, type LstatFn } from "../platform/fs.js";

function getPortsPath(): string {
  const gitDir = getCommonDir();
  return path.join(gitDir, PORTS_FILENAME);
}

const emptyPorts = (): PortStore => ({ allocations: {}, nextOffset: 1 });

function normalise(store: PortStore): PortStore {
  if (!store || typeof store !== "object") return emptyPorts();
  if (!store.allocations || typeof store.allocations !== "object") store.allocations = {};
  if (typeof store.nextOffset !== "number") store.nextOffset = 1;
  return store;
}

export function loadPortStore(): PortStore {
  return normalise(readJson(getPortsPath(), emptyPorts));
}

/**
 * Allocate a port offset for a branch.
 * If manualPort is provided, calculate the offset from it.
 * Otherwise, auto-assign the next available offset.
 * Locked read-modify-write: parallel creates get distinct offsets.
 */
export function allocatePort(
  branch: string,
  config: PortsConfig,
  manualPort?: number,
): number {
  return updateJson(getPortsPath(), emptyPorts, (raw) => {
    const store = normalise(raw);

    // Already allocated?
    if (store.allocations[branch]) {
      return store.allocations[branch].offset;
    }

    let offset: number;
    if (manualPort !== undefined) {
      offset = Math.floor((manualPort - config.basePort) / config.increment);
      if (offset < 1) offset = store.nextOffset;
    } else {
      offset = store.nextOffset;
    }

    store.allocations[branch] = { branch, offset };
    store.nextOffset = Math.max(store.nextOffset, offset) + 1;
    return offset;
  });
}

export function deallocatePort(branch: string): void {
  updateJson(getPortsPath(), emptyPorts, (raw) => {
    delete normalise(raw).allocations[branch];
  });
}

/**
 * Get the actual port value for an env var given the offset.
 */
export function getPortValue(
  envVar: string,
  baseEnvContent: string,
  offset: number,
  config: PortsConfig,
): number {
  // Try to find the base value from the env content
  const regex = new RegExp(`^${envVar}=(\\d+)`, "m");
  const match = baseEnvContent.match(regex);
  const baseValue = match ? parseInt(match[1], 10) : config.basePort;
  return baseValue + offset * config.increment;
}

/**
 * Bump the `:<port>` segment inside a URL-valued env var.
 * The non-greedy prefix lands on the colon that immediately precedes digits,
 * so the scheme colon (e.g. `http:`) is skipped and any trailing path is kept.
 */
function bumpUrlPort(
  content: string,
  envVar: string,
  offset: number,
  increment: number,
): string {
  const regex = new RegExp(`^(${envVar}=.*?:)(\\d+)`, "m");
  const match = content.match(regex);
  if (!match) return content;
  const newValue = parseInt(match[2], 10) + offset * increment;
  return content.replace(regex, `$1${newValue}`);
}

/**
 * Rewrite port values in an .env file content string.
 */
export function rewritePorts(
  envContent: string,
  offset: number,
  config: PortsConfig,
): string {
  let result = envContent;

  for (const envVar of config.envVars) {
    const regex = new RegExp(`^(${envVar})=(\\d+)`, "m");
    const match = result.match(regex);
    if (match) {
      const baseValue = parseInt(match[2], 10);
      const newValue = baseValue + offset * config.increment;
      result = result.replace(regex, `$1=${newValue}`);
    }
  }

  for (const envVar of config.urlEnvVars ?? []) {
    result = bumpUrlPort(result, envVar, offset, config.increment);
  }

  return result;
}

/**
 * The worktree's own .env files: `.env` at the root and `apps/*\/.env*`.
 * Anything reached through a link (the file itself, `apps`, or `apps/<x>`)
 * belongs to the link target, usually the main checkout, so it is neither
 * listed through nor returned; a one-line notice says so.
 */
export function findEnvFiles(worktreePath: string, lstat: LstatFn = fs.lstatSync): string[] {
  const owned = (p: string): boolean => {
    const link = linkAtOrAbove(worktreePath, p, lstat);
    if (!link) return true;
    const rel = (q: string) => path.relative(worktreePath, q).split(path.sep).join("/");
    console.log(`Skipping ${rel(p)}: '${rel(link)}' is a link, so the file is not this worktree's to rewrite.`);
    return false;
  };
  const files: string[] = [];
  const rootEnv = path.join(worktreePath, ".env");
  if (fs.existsSync(rootEnv) && owned(rootEnv)) files.push(rootEnv);

  const appsDir = path.join(worktreePath, "apps");
  if (fs.existsSync(appsDir) && owned(appsDir)) {
    for (const app of fs.readdirSync(appsDir, { withFileTypes: true })) {
      if (!app.isDirectory()) continue;
      const appDir = path.join(appsDir, app.name);
      if (!owned(appDir)) continue;
      for (const file of fs.readdirSync(appDir)) {
        if (file.startsWith(".env") && owned(path.join(appDir, file))) {
          files.push(path.join(appDir, file));
        }
      }
    }
  }
  return files;
}

/**
 * Rewrite ports in all .env files within a worktree directory.
 */
export function rewritePortsInWorktree(
  worktreePath: string,
  offset: number,
  config: PortsConfig,
): void {
  for (const filePath of findEnvFiles(worktreePath)) {
    rewriteEnvFile(filePath, offset, config);
  }
}

function rewriteEnvFile(
  filePath: string,
  offset: number,
  config: PortsConfig,
): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf-8");
  const rewritten = rewritePorts(content, offset, config);
  if (rewritten !== content) {
    fs.writeFileSync(filePath, rewritten, "utf-8");
  }
}

/**
 * Expand {repo} and {branch} tokens in a template string.
 */
function expandEnvTemplate(
  template: string,
  context: { repo: string; branch: string },
): string {
  return template
    .replace(/\{repo\}/g, context.repo)
    .replace(/\{branch\}/g, context.branch);
}

/**
 * Set or append a single KEY=VALUE line in env file content.
 * Replaces an existing line if present; otherwise appends to the end.
 */
export function setEnvVar(
  envContent: string,
  key: string,
  value: string,
): string {
  const regex = new RegExp(`^${key}=.*$`, "m");
  if (regex.test(envContent)) {
    return envContent.replace(regex, `${key}=${value}`);
  }
  const sep = envContent.length === 0 || envContent.endsWith("\n") ? "" : "\n";
  return `${envContent}${sep}${key}=${value}\n`;
}

/**
 * Apply per-worktree unique env vars to all .env files in a worktree.
 * Templates in values support {repo} and {branch} (sanitized).
 * Walks the same set of .env files as rewritePortsInWorktree (findEnvFiles).
 */
export function applyUniqueEnvVars(
  worktreePath: string,
  vars: Record<string, string>,
  context: { repo: string; branch: string },
): void {
  const entries = Object.entries(vars);
  if (entries.length === 0) return;

  const targets = findEnvFiles(worktreePath);

  for (const filePath of targets) {
    if (!fs.existsSync(filePath)) continue;
    let content = fs.readFileSync(filePath, "utf-8");
    const original = content;
    for (const [key, template] of entries) {
      const value = expandEnvTemplate(template, context);
      content = setEnvVar(content, key, value);
    }
    if (content !== original) {
      fs.writeFileSync(filePath, content, "utf-8");
    }
  }
}
