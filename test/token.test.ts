import { describe, expect, it } from "vitest";
import { resolveToken } from "../src/token.js";

const noGh = () => undefined;

describe("resolveToken", () => {
  it("prefers --token over everything else", () => {
    expect(
      resolveToken({ flag: "a", env: { GITHUB_TOKEN: "b", GH_TOKEN: "c" }, ghToken: () => "d" }),
    ).toEqual({ token: "a", source: "--token" });
  });

  it("uses GITHUB_TOKEN before GH_TOKEN", () => {
    expect(resolveToken({ env: { GITHUB_TOKEN: "b", GH_TOKEN: "c" }, ghToken: noGh })).toEqual({
      token: "b",
      source: "GITHUB_TOKEN",
    });
  });

  it("skips empty and whitespace values", () => {
    expect(resolveToken({ flag: "", env: { GITHUB_TOKEN: "  ", GH_TOKEN: "c" }, ghToken: noGh })).toEqual({
      token: "c",
      source: "GH_TOKEN",
    });
  });

  it("falls back to gh and trims its output", () => {
    expect(resolveToken({ env: {}, ghToken: () => "gho_x\n" })).toEqual({
      token: "gho_x",
      source: "gh auth token",
    });
  });

  it("does not run gh when an environment token is set", () => {
    let asked = false;
    resolveToken({ env: { GH_TOKEN: "c" }, ghToken: () => ((asked = true), "d") });
    expect(asked).toBe(false);
  });

  it("returns none when nothing is set", () => {
    expect(resolveToken({ env: {}, ghToken: noGh })).toEqual({ source: "none" });
  });
});
