import { describe, it, expect } from "vitest";
import { createCommand } from "../../src/commands/create.js";

describe("commands/create", () => {
  it("is defined with correct name", () => {
    expect(createCommand.name()).toBe("create");
  });

  it("requires branch argument", () => {
    const args = createCommand.registeredArguments;
    expect(args.length).toBe(1);
    expect(args[0].required).toBe(true);
  });

  it("has --from as required option", () => {
    const fromOpt = createCommand.options.find((o) => o.long === "--from");
    expect(fromOpt).toBeDefined();
    expect(fromOpt!.mandatory).toBe(true);
  });

  it("has --local option", () => {
    const opt = createCommand.options.find((o) => o.long === "--local");
    expect(opt).toBeDefined();
  });

  it("has --remote option", () => {
    const opt = createCommand.options.find((o) => o.long === "--remote");
    expect(opt).toBeDefined();
  });

  it("has --port option", () => {
    const opt = createCommand.options.find((o) => o.long === "--port");
    expect(opt).toBeDefined();
  });
});
