import { describe, expect, it } from "vitest";
import { parseRepo } from "../src/repo.js";
import { createLimiter } from "../src/limit.js";

describe("parseRepo", () => {
  it.each([
    ["octo/hello", { owner: "octo", repo: "hello" }],
    ["https://github.com/octo/hello", { owner: "octo", repo: "hello" }],
    ["https://github.com/octo/hello.git", { owner: "octo", repo: "hello" }],
    ["github.com/octo/hello/", undefined],
    ["octo", undefined],
    ["octo/hello/extra", undefined],
    ["octo/hel lo", undefined],
    ["", undefined],
  ])("%j", (input, expected) => {
    expect(parseRepo(input)).toEqual(expected);
  });
});

describe("createLimiter", () => {
  it("runs at most n tasks at once and keeps results", async () => {
    const limit = createLimiter(2);
    let active = 0;
    let max = 0;
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        limit(async () => {
          active++;
          max = Math.max(max, active);
          await new Promise((r) => setTimeout(r, 2));
          active--;
          return n * 10;
        }),
      ),
    );
    expect(results).toEqual([10, 20, 30, 40, 50]);
    expect(max).toBe(2);
  });

  it("frees the slot when a task throws", async () => {
    const limit = createLimiter(1);
    await expect(limit(async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    await expect(limit(async () => "ok")).resolves.toBe("ok");
  });
});
