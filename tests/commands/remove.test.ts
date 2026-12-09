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
