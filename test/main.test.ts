import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { capture } from "./helpers.js";

describe("cli", () => {
  it("prints the version", async () => {
    expect(await capture(["--version"])).toEqual({ code: 0, stdout: `${pkg.version}\n`, stderr: "" });
  });

  it("prints help with no arguments", async () => {
    const r = await capture([]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage");
  });

  it("rejects unknown options with exit code 2", async () => {
    const r = await capture(["--nope"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--help");
  });
});
