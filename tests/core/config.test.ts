import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createTempDir, type TempDirContext } from "../helpers/mock-fs.js";
import { loadConfig } from "../../src/core/config.js";
import { DEFAULT_CONFIG, CONFIG_FILENAME } from "../../src/constants.js";

describe("core/config", () => {
  let ctx: TempDirContext;

  beforeEach(() => {
    ctx = createTempDir("config-test-");
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it("returns defaults when no config file exists", () => {
    const config = loadConfig(ctx.root);
    expect(config).toEqual(DEFAULT_CONFIG);
  });

  it("merges user config over defaults", () => {
    const userConfig = {
      worktreeDir: "../custom--{branch}",
      postCreate: ["echo hello"],
    };
    fs.writeFileSync(
      path.join(ctx.root, CONFIG_FILENAME),
      JSON.stringify(userConfig),
    );

    const config = loadConfig(ctx.root);
    expect(config.worktreeDir).toBe("../custom--{branch}");
    expect(config.postCreate).toEqual(["echo hello"]);
    // Defaults preserved for unspecified fields
    expect(config.files).toEqual(DEFAULT_CONFIG.files);
    expect(config.ports).toEqual(DEFAULT_CONFIG.ports);
  });

  it("merges partial ports config with defaults", () => {
    const userConfig = {
      ports: { basePort: 4000 },
    };
    fs.writeFileSync(
      path.join(ctx.root, CONFIG_FILENAME),
      JSON.stringify(userConfig),
    );

    const config = loadConfig(ctx.root);
    expect(config.ports.basePort).toBe(4000);
    expect(config.ports.increment).toBe(DEFAULT_CONFIG.ports.increment);
    expect(config.ports.envVars).toEqual(DEFAULT_CONFIG.ports.envVars);
  });

  it("handles invalid JSON gracefully by throwing", () => {
    fs.writeFileSync(path.join(ctx.root, CONFIG_FILENAME), "not json{{{");
    expect(() => loadConfig(ctx.root)).toThrow();
  });
});
