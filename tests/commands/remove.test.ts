import { describe, it, expect } from "vitest";
import { removeCommand } from "../../src/commands/remove.js";

describe("commands/remove", () => {
  it("is defined with correct name", () => {
    expect(removeCommand.name()).toBe("remove");
  });

  it("requires branch argument", () => {
    const args = removeCommand.registeredArguments;
    expect(args.length).toBe(1);
    expect(args[0].required).toBe(true);
  });

  it("has --force option", () => {
    const opt = removeCommand.options.find((o) => o.long === "--force");
    expect(opt).toBeDefined();
  });

  it("has --yes / -y option", () => {
    const opt = removeCommand.options.find((o) => o.long === "--yes");
    expect(opt).toBeDefined();
    expect(opt?.short).toBe("-y");
  });
});

import path from "node:path";
import os from "node:os";
import { protectedTargetReason } from "../../src/commands/remove.js";

describe("protectedTargetReason", () => {
  const r = path.join(os.tmpdir(), "x");
  it("refuses the first `git worktree list` entry whatever its path", () => {
    expect(protectedTargetReason(0, path.join(r, "gd"), path.join(r, "gd"))).toMatch(/main worktree/);
  });
  it("refuses a target that contains the common git dir", () => {
    expect(protectedTargetReason(1, path.join(r, "wt"), path.join(r, "wt", "inner", "gd"))).toMatch(/git directory/);
    expect(protectedTargetReason(1, path.join(r, "wt"), path.join(r, "wt"))).toMatch(/git directory/);
  });
  it("allows an ordinary linked worktree", () => {
    expect(protectedTargetReason(1, path.join(r, "repo--f"), path.join(r, "repo", ".git"))).toBeNull();
    // prefix match on the name alone is not containment
    expect(protectedTargetReason(1, path.join(r, "repo"), path.join(r, "repo2", ".git"))).toBeNull();
  });
});
