import { describe, it, expect } from "vitest";
import type { GenContext } from "@metaobjectsdev/codegen-ts";
import { MetaDataLoader, composeRegistry, coreProviders, isMetaObject } from "@metaobjectsdev/metadata";
import { structuredCompletion } from "../../src/codegen/structured-completion-generator";
import { wizardsofoddProvider } from "../../src/codegen/wizardsofodd-provider";

// The structured-completion generator, run against a small in-memory model. The model
// id, effort level, and token budget of each tool call are metadata (@model, @effort,
// @maxTokens on the template.toolcall), so the generated wrapper is where they reach
// the HTTP client.
function model(toolcallAttrs: string): string {
  return `
metadata:
  package: demo
  children:
    - object.value:
        name: Answer
        children:
          - field.string:
              name: text
              required: true
    - template.toolcall:
        name: emitAnswer
        toolName: emit_answer
        payloadRef: Answer
        retryReminder: Call the tool.
${toolcallAttrs}
`;
}

async function loadStrict(src: string) {
  const registry = composeRegistry([...coreProviders, wizardsofoddProvider]);
  return MetaDataLoader.fromString(src, "yaml", { registry, strict: true });
}

async function generate(src: string, streaming?: readonly string[]) {
  const { root, errors } = await loadStrict(src);
  expect(errors).toEqual([]);
  const ctx: GenContext = {
    entities: root.children().filter(isMetaObject),
    loadedRoot: root,
    matches: () => true,
    config: { outDir: "generated", extStyle: "none", dbImport: "./db", dialect: "sqlite" },
    warn: () => {},
  };
  return structuredCompletion(streaming ? { streaming } : {}).generate(ctx);
}

describe("structuredCompletion generator", () => {
  it("passes the toolcall's @model, @maxTokens, and optional @effort to every call", async () => {
    const [file] = await generate(
      model("        model: claude-sonnet-5-6\n        effort: low\n        maxTokens: 2048"),
      ["emitAnswer"],
    );
    expect(file?.content).toContain('export const EMIT_ANSWER_MODEL = "claude-sonnet-5-6";');
    expect(file?.content).toContain("export const EMIT_ANSWER_MAX_TOKENS = 2048;");
    expect(file?.content).toContain('export const EMIT_ANSWER_EFFORT = "low" as const;');
    // 2 calls in callEmitAnswer + 3 calls in streamEmitAnswer (try + 2 retry paths).
    expect(file?.content.match(/model: EMIT_ANSWER_MODEL,/g)).toHaveLength(5);
    expect(file?.content.match(/maxTokens: EMIT_ANSWER_MAX_TOKENS,/g)).toHaveLength(5);
    expect(file?.content.match(/effort: EMIT_ANSWER_EFFORT,/g)).toHaveLength(5);
    expect(file?.content.match(/timerName: "demo::emitAnswer",/g)).toHaveLength(5);
  });

  it("omits effort when @effort is not declared on the toolcall", async () => {
    const [file] = await generate(model("        model: claude-sonnet-4-6\n        maxTokens: 1024"));
    expect(file?.content).not.toContain("EMIT_ANSWER_EFFORT");
    expect(file?.content).not.toContain("effort:");
  });

  it("rejects an @effort value outside the closed list during strict metadata load", async () => {
    const { errors } = await loadStrict(
      model("        model: claude-sonnet-5-6\n        effort: turbo\n        maxTokens: 2048"),
    );
    expect(errors.length).toBeGreaterThan(0);
  });

  it("refuses a toolcall whose @model is not in the price table", async () => {
    await expect(
      generate(model("        model: claude-unpriced-99\n        maxTokens: 2048")),
    ).rejects.toThrow(/Unknown model "claude-unpriced-99"/);
  });

  it("refuses a toolcall that declares no @model", async () => {
    await expect(generate(model("        maxTokens: 777"))).rejects.toThrow(/emitAnswer.*@model/);
  });

  it("refuses a toolcall that declares no @maxTokens", async () => {
    await expect(generate(model("        model: claude-sonnet-5-6"))).rejects.toThrow(/emitAnswer.*@maxTokens/);
  });
});
