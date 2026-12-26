// The build stamp: `npm run build:web` writes public/version.json so anyone can
// ask the live site which commit it is running (`curl
// https://wizardsofodd.com/version.json`). The Worker serves the file with
// `Cache-Control: no-store` (src/handlers/version.ts) so a deploy is visible at
// once. The commit comes from SITE_COMMIT when set, else `git rev-parse HEAD`;
// with neither, the build fails rather than stamp a wrong or empty version.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

/** Env var naming the commit when the build is not run from a git checkout. */
export const COMMIT_ENV_VAR = "SITE_COMMIT";

/** The exact shape of version.json — nothing else ever goes in the file. */
export interface VersionFile {
  commit: string;
  builtAt: string;
}

/** A full 40-hex-char git SHA-1. */
const FULL_SHA = /^[0-9a-f]{40}$/;

export interface ResolveCommitOptions {
  /** Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Stands in for `git rev-parse HEAD`; defaults to running git. */
  gitHead?: () => string;
}

/**
 * The commit the site was built from: SITE_COMMIT when set and non-blank, else
 * the HEAD of the checkout. Throws with a plain message when neither can name
 * a commit, so a build never stamps an unknown version.
 */
export function resolveCommit(options: ResolveCommitOptions = {}): string {
  const env = options.env ?? process.env;
  const fromEnv = env[COMMIT_ENV_VAR]?.trim();
  if (fromEnv) return fromEnv;
  const gitHead =
    options.gitHead ??
    (() =>
      execFileSync("git", ["rev-parse", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim());
  let sha = "";
  try {
    sha = gitHead();
  } catch {
    // Not a git checkout (or no commits yet) — fall through to the plain failure.
  }
  if (FULL_SHA.test(sha)) return sha;
  throw new Error(
    `build:web cannot tell which commit it is building: set ${COMMIT_ENV_VAR} ` +
      "to the full commit SHA, or build from a git checkout that has a HEAD commit.",
  );
}

/** The version.json object: exactly the commit and the build time. */
export function versionFile(commit: string, builtAt: string): VersionFile {
  return { commit, builtAt };
}

/** Writes <dir>/version.json and returns the path. */
export function writeVersionFile(dir: string, version: VersionFile): string {
  const file = path.join(dir, "version.json");
  writeFileSync(file, `${JSON.stringify(version, null, 2)}\n`, "utf8");
  return file;
}
