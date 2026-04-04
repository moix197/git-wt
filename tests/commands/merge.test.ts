import { describe, it, expect } from "vitest";
import { mergeCommand } from "../../src/commands/merge.js";

describe("commands/merge", () => {
  it("is defined with correct name", () => {
    expect(mergeCommand.name()).toBe("merge");
  });

  it("requires branch argument", () => {
    const args = mergeCommand.registeredArguments;
    expect(args.length).toBe(1);
    expect(args[0].required).toBe(true);
  });

  it("has --into option", () => {
    const opt = mergeCommand.options.find((o) => o.long === "--into");
    expect(opt).toBeDefined();
  });

  it("has --remove option", () => {
    const opt = mergeCommand.options.find((o) => o.long === "--remove");
    expect(opt).toBeDefined();
  });
});
