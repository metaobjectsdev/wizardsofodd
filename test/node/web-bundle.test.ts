import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Rollup } from "vite";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function isOutputChunk(item: Rollup.OutputChunk | Rollup.OutputAsset): item is Rollup.OutputChunk {
  return item.type === "chunk";
}

function collectOutputs(result: Awaited<ReturnType<typeof build>>): Rollup.OutputChunk[] {
  const outputs = Array.isArray(result) ? result : [result];
  const chunks: Rollup.OutputChunk[] = [];
  for (const out of outputs) {
    if ("output" in out) {
      for (const item of out.output) {
        if (isOutputChunk(item)) chunks.push(item);
      }
    }
  }
  return chunks;
}

describe("SPA production bundle", () => {
  it("excludes Zod from the Vite browser build module graph and emitted JS", async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "woo-web-bundle-"));
    try {
      const result = await build({
        configFile: path.join(REPO_ROOT, "vite.config.ts"),
        logLevel: "silent",
        build: {
          outDir,
          emptyOutDir: true,
        },
      });
      const chunks = collectOutputs(result);
      expect(chunks.length).toBeGreaterThan(0);

      const zodModules = chunks.flatMap((chunk) =>
        chunk.moduleIds.filter((id) => /[\\/]node_modules[\\/]zod(?:[\\/]|$)/.test(id)),
      );
      expect(zodModules, `Unexpected Zod modules in browser bundle: ${zodModules.join(", ")}`).toEqual([]);

      for (const chunk of chunks) {
        expect(chunk.code.includes("ZodError"), `ZodError appeared in built chunk ${chunk.fileName}`).toBe(false);
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("committed public/index.html points to a bundle without Zod", () => {
    const html = readFileSync(path.join(REPO_ROOT, "public/index.html"), "utf8");
    const match = html.match(/src="(\/assets\/[^"]+\.js)"/);
    expect(match, "public/index.html must reference a built /assets/*.js bundle").not.toBeNull();
    const bundlePath = path.join(REPO_ROOT, "public", match![1]);
    const bundleCode = readFileSync(bundlePath, "utf8");
    expect(bundleCode.includes("ZodError"), `Committed bundle ${match![1]} must not contain Zod`).toBe(false);
  });
});
