import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { run } from "../src/main.js";

function capture(argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = run(argv, {
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
  });
  return { code, stdout, stderr };
}

describe("cli", () => {
  it("prints the version", () => {
    expect(capture(["--version"])).toEqual({ code: 0, stdout: `${pkg.version}\n`, stderr: "" });
  });

  it("prints help with no arguments", () => {
    const r = capture([]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage");
  });

  it("rejects unknown options with exit code 2", () => {
    const r = capture(["--nope"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--help");
  });
});
