import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  COMMIT_ENV_VAR,
  resolveCommit,
  versionFile,
  writeVersionFile,
} from "../../src/config/version-file";

const SHA = "0123456789abcdef0123456789abcdef01234567";

// These tests touch the real disk (a temp dir), so they run in the plain-node
// Vitest project, not the Workers pool — workerd has no real filesystem.

describe("resolveCommit", () => {
  it("prefers SITE_COMMIT over git", () => {
    expect(resolveCommit({ env: { [COMMIT_ENV_VAR]: SHA }, gitHead: () => "f".repeat(40) })).toBe(SHA);
  });

  it("falls back to git HEAD when the env var is unset or blank", () => {
    expect(resolveCommit({ env: {}, gitHead: () => SHA })).toBe(SHA);
    expect(resolveCommit({ env: { [COMMIT_ENV_VAR]: "   " }, gitHead: () => SHA })).toBe(SHA);
  });

  it("fails with a plain message when neither can name a commit", () => {
    const noGit = () => {
      throw new Error("not a git checkout");
    };
    for (const gitHead of [noGit, () => "", () => "not-a-sha"]) {
      expect(() => resolveCommit({ env: {}, gitHead })).toThrow(new RegExp(COMMIT_ENV_VAR));
    }
  });
});

describe("version.json", () => {
  it("names the commit and the build time, and nothing else", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "version-file-"));
    try {
      const file = writeVersionFile(dir, versionFile(SHA, "2026-12-25T00:00:00.000Z"));
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      expect(parsed).toEqual({ commit: SHA, builtAt: "2026-12-25T00:00:00.000Z" });
      expect(Object.keys(parsed as object).sort()).toEqual(["builtAt", "commit"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});