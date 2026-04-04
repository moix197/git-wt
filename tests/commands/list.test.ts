import { describe, it, expect } from "vitest";
import { listCommand } from "../../src/commands/list.js";

describe("commands/list", () => {
  it("is defined with correct name", () => {
    expect(listCommand.name()).toBe("list");
  });

  it("has no required arguments", () => {
    const args = listCommand.registeredArguments;
    expect(args.length).toBe(0);
  });
});
