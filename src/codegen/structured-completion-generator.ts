// Custom MO codegen Generator: emits src/llm/generated/toolcalls.ts — typed
// wrappers around `completeStructured` (and `streamStructured` for toolcalls
// opted in via `options.streaming`) that bake in the try → retry-with-stricter-
// reminder → optional-fallback ladder.
//
// Why custom: no shipped generator reads template.toolcall. The shipped LLM
// generators (extractor, output-parser, output-prompt) work from a template.prompt's
// @responseRef and parse a text reply; this app's replies are structured tool_use
// blocks validated against the payload's Zod schema, and nothing shipped emits the
// call itself, its retry ladder or its fallback.
//
// Source of truth: every `template.toolcall` node in the loaded MetaRoot.
// template.toolcall is a core MO subtype; wizardsofoddProvider EXTENDS it with the
// Anthropic @retryReminder, @effort and @model attrs (src/codegen/wizardsofodd-provider.ts),
// wired in metaobjects.config.ts via the providers: [...] field. Each toolcall node carries:
//   @toolName       wire tool name surfaced to Anthropic
//   @payloadRef     value-object whose Insert Zod schema is the runtime tool schema
//   @model          model id sent as the request's `model` (project provider; must be priced)
//   @effort         (optional) Anthropic output_config.effort level (project provider)
//   @maxTokens      token budget sent as the request's `max_tokens` (core attr)
//   @retryReminder  reminder appended on retry when the initial call fails
//   @fallback       (optional) canned payload returned on double-failure
//
// Streaming opt-in: `structuredCompletion({ streaming: ["emitWizardTake"] })`
// emits `streamEmit<Name>` ONLY for the listed toolcall names, so no unused
// streaming wrapper is generated.
//
// Demonstration value: adding a new structured tool to the council is a
// 1-file YAML drop in metaobjects/toolcalls/ + a regen — no orchestrator
// edits, no new prompt constants, no copy-pasted retry ladder.

import type { Generator, EmittedFile, GenContext } from "@metaobjectsdev/codegen-ts";
import { oncePerRun, GENERATED_EDIT_NOTE } from "@metaobjectsdev/codegen-ts";
import {
  stripPackage,
  TYPE_TEMPLATE,
  TEMPLATE_SUBTYPE_TOOLCALL,
  TEMPLATE_ATTR_TOOL_NAME,
  TEMPLATE_ATTR_PAYLOAD_REF,
  TEMPLATE_ATTR_MODEL,
  TEMPLATE_ATTR_MAX_TOKENS,
} from "@metaobjectsdev/metadata";
// The Anthropic-flavored attrs live on the project provider; read them through
// the SAME constants it registers them under (no declared-vs-read drift).
import {
  TEMPLATE_ATTR_EFFORT,
  TEMPLATE_ATTR_FALLBACK,
  TEMPLATE_ATTR_RETRY_REMINDER,
  TEMPLATE_EFFORT_LEVELS,
  type TemplateEffortLevel,
} from "./wizardsofodd-provider";
import { priceForModel } from "../spend/pricing";

export interface StructuredCompletionOptions {
  /**
   * Names of `template.toolcall` nodes (e.g. `"emitWizardTake"`) for which a
   * streaming `streamEmit<Name>` async generator should be emitted alongside
   * `callEmit<Name>`. Only listed toolcalls get streaming wrappers.
   */
  readonly streaming?: readonly string[];
}

interface ToolcallSpec {
  /** PascalCase-able identifier; drives the emitted function name. */
  name: string;
  /** Full model name (`pkg::name`) passed to call timers. */
  fullName: string;
  /** Wire tool name surfaced to Anthropic (matches the tool block's `name`). */
  toolName: string;
  /** Payload value-object whose Insert schema is the runtime tool schema. */
  payloadRef: string;
  /** Appended to the system prompt on retry when the initial call fails. */
  retryReminder: string;
  /** Target model id (@model, registered on template.toolcall by the project provider). */
  model: string;
  /** Optional Anthropic output_config.effort level (@effort, registered on template.toolcall). */
  effort?: TemplateEffortLevel;
  /** Token budget for the structured response (core @maxTokens). */
  maxTokens: number;
  /**
   * Optional canned payload returned on double-failure instead of rethrowing.
   * When present, must satisfy the payloadRef's type at runtime — embedded as
   * a typed literal in the generated file.
   */
  fallback?: Record<string, unknown>;
}

function discoverToolcalls(ctx: GenContext): ToolcallSpec[] {
  const specs: ToolcallSpec[] = [];
  // ADR-0039: RESOLVING accessors (children()/attr()) by default — an abstract
  // toolcall + `extends` (say, to share a common @retryReminder) would still
  // resolve. @fallback rides the attr.properties bag (see wizardsofodd-provider.ts);
  // attr() reads it back the same way as a first-class attr.
  for (const child of ctx.loadedRoot.children()) {
    if (child.type !== TYPE_TEMPLATE || child.subType !== TEMPLATE_SUBTYPE_TOOLCALL) continue;
    const toolName = child.attr(TEMPLATE_ATTR_TOOL_NAME);
    const payloadRef = child.attr(TEMPLATE_ATTR_PAYLOAD_REF);
    const retryReminder = child.attr(TEMPLATE_ATTR_RETRY_REMINDER);
    const fallback = child.attr(TEMPLATE_ATTR_FALLBACK);
    const model = child.attr(TEMPLATE_ATTR_MODEL);
    const effort = child.attr(TEMPLATE_ATTR_EFFORT);
    const maxTokens = child.attr(TEMPLATE_ATTR_MAX_TOKENS);
    if (typeof toolName !== "string" || !toolName) {
      throw new Error(`structured-completion: template.toolcall "${child.name}" is missing required @toolName`);
    }
    if (typeof payloadRef !== "string" || !payloadRef) {
      throw new Error(`structured-completion: template.toolcall "${child.name}" is missing required @payloadRef`);
    }
    if (typeof retryReminder !== "string" || !retryReminder) {
      throw new Error(`structured-completion: template.toolcall "${child.name}" is missing required @retryReminder`);
    }
    if (typeof model !== "string" || !model) {
      throw new Error(`structured-completion: template.toolcall "${child.name}" is missing required @model`);
    }
    // Fail codegen immediately if the model is absent from the spend price table.
    priceForModel(model);
    if (effort !== undefined && (typeof effort !== "string" || !(TEMPLATE_EFFORT_LEVELS as readonly string[]).includes(effort))) {
      throw new Error(
        `structured-completion: template.toolcall "${child.name}" has invalid @effort "${String(effort)}" (allowed: ${TEMPLATE_EFFORT_LEVELS.join(", ")})`,
      );
    }
    if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens <= 0) {
      throw new Error(`structured-completion: template.toolcall "${child.name}" is missing required @maxTokens (a positive integer)`);
    }
    specs.push({
      name: child.name,
      fullName: child.resolutionKey(),
      toolName,
      // @payloadRef canonicalizes to an FQN (pkg::Type) under 0.15 (ADR-0032/0041);
      // strip the package for the local TS type + import path.
      payloadRef: stripPackage(payloadRef),
      retryReminder,
      model,
      ...(effort !== undefined ? { effort: effort as TemplateEffortLevel } : {}),
      maxTokens,
      ...(fallback !== undefined ? { fallback: fallback as Record<string, unknown> } : {}),
    });
  }
  // Stable order by name so the emitted file is byte-deterministic across runs.
  specs.sort((a, b) => a.name.localeCompare(b.name));
  return specs;
}

function pascalCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function screamingSnake(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
}

function indentJsonAsTsLiteral(value: unknown, indent: number): string {
  // JSON.stringify produces valid TypeScript literal syntax for plain data
  // (objects, arrays, strings, numbers, booleans, null). The fallback payloads
  // are exactly that shape — no functions, no dates, no undefined.
  const pad = " ".repeat(indent);
  return JSON.stringify(value, null, 2)
    .split("\n")
    .map((line, i) => (i === 0 ? line : pad + line))
    .join("\n");
}

function emitStreamToolcallFunction(spec: ToolcallSpec): string {
  const stem = pascalCase(spec.name).replace(/^Emit/, "");
  const fnName = `streamEmit${stem}`;
  const reminderConst = `${screamingSnake(spec.name)}_REMINDER`;
  const modelConst = `${screamingSnake(spec.name)}_MODEL`;
  const maxTokensConst = `${screamingSnake(spec.name)}_MAX_TOKENS`;
  const effortConst = spec.effort !== undefined ? `${screamingSnake(spec.name)}_EFFORT` : null;
  const effortLine = effortConst ? `\n        effort: ${effortConst},` : "";
  const effortLineTry = effortConst ? `\n      effort: ${effortConst},` : "";
  const payload = spec.payloadRef;
  const schemaImport = `${payload}InsertSchema`;
  const hasFallback = spec.fallback !== undefined;
  const fallbackConst = hasFallback ? `${screamingSnake(spec.name)}_FALLBACK` : null;

  const retryComplete = `      const value = await completeStructured<${payload}>({
        apiKey: p.apiKey,
        system: withReminder(p.system, ${reminderConst}),
        messages: p.messages,
        toolName: ${JSON.stringify(spec.toolName)},
        toolSchema: ${schemaImport},
        model: ${modelConst},
        maxTokens: ${maxTokensConst},${effortLine}
        timerName: ${JSON.stringify(spec.fullName)},
        ...optional,
      });
      yield { type: "result", value };`;

  const retryStream = `      yield* streamStructured<${payload}>({
        apiKey: p.apiKey,
        system: withReminder(p.system, ${reminderConst}),
        messages: p.messages,
        toolName: ${JSON.stringify(spec.toolName)},
        toolSchema: ${schemaImport},
        model: ${modelConst},
        maxTokens: ${maxTokensConst},${effortLine}
        timerName: ${JSON.stringify(spec.fullName)},
        streamField: p.streamField,
        ...streamOptional,
      });`;

  const retryBranch = hasFallback
    ? `    try {
      if (emittedDelta) {
${retryComplete}
      } else {
${retryStream}
      }
    } catch (retryErr) {
      if (!(retryErr instanceof MalformedToolCallError)) throw retryErr;
      yield { type: "result", value: ${fallbackConst} };
    }`
    : `    if (emittedDelta) {
${retryComplete}
    } else {
${retryStream}
    }`;

  return `export async function* ${fnName}(p: StreamToolcallParams<${payload}>): AsyncGenerator<StreamStructuredEvent<${payload}>> {
  const optional = pickOptional(p);
  const streamOptional = pickStreamOptional(p);
  let emittedDelta = false;
  try {
    for await (const ev of streamStructured<${payload}>({
      apiKey: p.apiKey,
      system: p.system,
      messages: p.messages,
      toolName: ${JSON.stringify(spec.toolName)},
      toolSchema: ${schemaImport},
      model: ${modelConst},
      maxTokens: ${maxTokensConst},${effortLineTry}
      timerName: ${JSON.stringify(spec.fullName)},
      streamField: p.streamField,
      ...streamOptional,
    })) {
      if (ev.type === "delta") emittedDelta = true;
      yield ev;
    }
    return;
  } catch (err) {
    // Only a MALFORMED model response earns a reminder-retry. Transport/stream
    // errors propagate without a second call. When attempt 1 already streamed
    // deltas, retry non-streaming so attempt 2 never appends onto attempt 1's
    // unvalidated draft; the finished result (or error) replaces/clears it.
    if (!(err instanceof MalformedToolCallError)) throw err;
${retryBranch}
  }
}
`;
}

function emitToolcallFunction(spec: ToolcallSpec, emitStream: boolean): string {
  const fnName = `callEmit${pascalCase(spec.name).replace(/^Emit/, "")}`;
  // Strip a leading "Emit" if the YAML name already starts that way (e.g.
  // "emitWizardTake" → callEmitWizardTake, not callEmitEmitWizardTake).
  const reminderConst = `${screamingSnake(spec.name)}_REMINDER`;
  const modelConst = `${screamingSnake(spec.name)}_MODEL`;
  const maxTokensConst = `${screamingSnake(spec.name)}_MAX_TOKENS`;
  const effortConst = spec.effort !== undefined ? `${screamingSnake(spec.name)}_EFFORT` : null;
  const effortLineTry = effortConst ? `\n      effort: ${effortConst},` : "";
  const effortLineRetry = effortConst ? `\n        effort: ${effortConst},` : "";
  const payload = spec.payloadRef;
  const schemaImport = `${payload}InsertSchema`;
  const hasFallback = spec.fallback !== undefined;

  const tryBlock = `    return await completeStructured<${payload}>({
      apiKey: p.apiKey,
      system: p.system,
      messages: p.messages,
      toolName: ${JSON.stringify(spec.toolName)},
      toolSchema: ${schemaImport},
      model: ${modelConst},
      maxTokens: ${maxTokensConst},${effortLineTry}
      timerName: ${JSON.stringify(spec.fullName)},
      ...optional,
    });`;

  const retryBlock = `      return await completeStructured<${payload}>({
        apiKey: p.apiKey,
        system: withReminder(p.system, ${reminderConst}),
        messages: p.messages,
        toolName: ${JSON.stringify(spec.toolName)},
        toolSchema: ${schemaImport},
        model: ${modelConst},
        maxTokens: ${maxTokensConst},${effortLineRetry}
        timerName: ${JSON.stringify(spec.fullName)},
        ...optional,
      });`;

  const fallbackConst = hasFallback ? `${screamingSnake(spec.name)}_FALLBACK` : null;

  const body = hasFallback
    ? `  const optional = pickOptional(p);
  try {
${tryBlock}
  } catch (err) {
    // Only a MALFORMED model response earns a reminder-retry. Transport errors
    // (rate limit, overload, server error) propagate — they are never retried
    // as if the model misbehaved, and never fabricated into the canned fallback.
    if (!(err instanceof MalformedToolCallError)) throw err;
    try {
${retryBlock}
    } catch (retryErr) {
      if (!(retryErr instanceof MalformedToolCallError)) throw retryErr;
      return ${fallbackConst};
    }
  }`
    : `  const optional = pickOptional(p);
  try {
${tryBlock}
  } catch (err) {
    // Reminder-retry only on a malformed response; transport errors propagate.
    if (!(err instanceof MalformedToolCallError)) throw err;
${retryBlock}
  }`;

  const fallbackDecl = hasFallback
    ? `\nconst ${fallbackConst}: ${payload} = ${indentJsonAsTsLiteral(spec.fallback, 0)};\n`
    : "";

  const streamFn = emitStream ? `\n${emitStreamToolcallFunction(spec)}` : "";

  const effortDecl = effortConst
    ? `export const ${effortConst} = ${JSON.stringify(spec.effort)} as const;\n`
    : "";

  return `export const ${modelConst} = ${JSON.stringify(spec.model)};
export const ${maxTokensConst} = ${spec.maxTokens};
${effortDecl}const ${reminderConst} =
  ${JSON.stringify(spec.retryReminder)};
${fallbackDecl}
export async function ${fnName}(p: ToolcallParams): Promise<${payload}> {
${body}
}
${streamFn}`;
}

export const structuredCompletion = (options: StructuredCompletionOptions = {}): Generator => ({
  name: "structured-completion",
  target: "llm",
  generate: oncePerRun((_entities, ctx): EmittedFile[] => {
    const specs = discoverToolcalls(ctx);
    const streamingSet = new Set(options.streaming ?? []);
    const knownNames = new Set(specs.map((s) => s.name));
    for (const wanted of streamingSet) {
      if (!knownNames.has(wanted)) {
        throw new Error(
          `structured-completion: streaming option names unknown template.toolcall "${wanted}"`,
        );
      }
    }
    const anyStreaming = streamingSet.size > 0;

    // Build the set of unique payload value-objects so we import each exactly
    // once. Two toolcalls referencing the same payload (unlikely but allowed)
    // share the import.
    const payloadRefs = Array.from(new Set(specs.map((s) => s.payloadRef))).sort();

    const payloadImports = payloadRefs
      .map(
        (p) =>
          `import { ${p}InsertSchema, type ${p} } from "../../db/generated/${p}";`,
      )
      .join("\n");

    const functions = specs.map((s) => emitToolcallFunction(s, streamingSet.has(s.name))).join("\n");

    const anthropicImports = anyStreaming
      ? `import { completeStructured, streamStructured, MalformedToolCallError, type AnthropicMessage, type StreamStructuredEvent, type SystemBlock, type UsageHook } from "../anthropic";`
      : `import { completeStructured, MalformedToolCallError, type AnthropicMessage, type SystemBlock, type UsageHook } from "../anthropic";`;

    const streamTypes = anyStreaming
      ? `
export interface StreamToolcallParams<T> extends ToolcallParams {
  streamField: Extract<keyof T, string>;
  chunkTimeoutMs?: number;
}

function pickStreamOptional<T>(
  p: StreamToolcallParams<T>,
): Pick<StreamToolcallParams<T>, "fetchImpl" | "onUsage" | "signal" | "chunkTimeoutMs"> {
  const o: Pick<StreamToolcallParams<T>, "fetchImpl" | "onUsage" | "signal" | "chunkTimeoutMs"> = pickOptional(p);
  if (p.chunkTimeoutMs !== undefined) o.chunkTimeoutMs = p.chunkTimeoutMs;
  return o;
}
`
      : "";

    const header = `// @generated by @metaobjectsdev/codegen-ts (via structured-completion) — ${GENERATED_EDIT_NOTE}
// AUTO-GENERATED — re-run \`npm run gen:db\`.
// Source of truth: every template.toolcall node under metaobjects/.
//
// Each callEmit<Name>(params) wrapper calls completeStructured with the
// configured tool name, payload schema, model id, max_tokens and optional
// effort (@model, @maxTokens, @effort on the template.toolcall). On a MALFORMED
// first response the wrapper retries ONCE with a stricter reminder appended to
// the system prompt. If the YAML declares a \`fallback\`, malformed double-failure
// returns the canned payload; otherwise it rethrows. Transport/API errors (rate
// limit, overload, server error) are NOT retried and NOT turned into a fallback —
// they propagate, so the caller can surface an honest failure instead of a
// fabricated result.

${anthropicImports}
${payloadImports}

export interface ToolcallParams {
  apiKey: string;
  system: string | SystemBlock[];
  messages: AnthropicMessage[];
  fetchImpl?: typeof fetch;
  onUsage?: UsageHook;
  signal?: AbortSignal;
}

/**
 * Append the stricter reminder to a system prompt, preserving its shape.
 * If the system was a SystemBlock[] (e.g. cache_control marked), the reminder
 * rides as a second non-cached block so the first block remains byte-equal
 * to the original (and therefore cacheable).
 */
function withReminder(system: string | SystemBlock[], reminder: string): string | SystemBlock[] {
  if (typeof system === "string") return \`\${system}\\n\\n\${reminder}\`;
  return [...system, { type: "text", text: reminder }];
}

/**
 * Strip undefined optional keys so exactOptionalPropertyTypes-style strictness
 * in completeStructured does not see an explicit \`undefined\` and complain.
 */
function pickOptional(p: ToolcallParams): Pick<ToolcallParams, "fetchImpl" | "onUsage" | "signal"> {
  const o: Pick<ToolcallParams, "fetchImpl" | "onUsage" | "signal"> = {};
  if (p.fetchImpl !== undefined) o.fetchImpl = p.fetchImpl;
  if (p.onUsage !== undefined) o.onUsage = p.onUsage;
  if (p.signal !== undefined) o.signal = p.signal;
  return o;
}
${streamTypes}
`;

    const content = header + functions;
    // Bare filename — the engine writes it under the "llm" target's outDir.
    return [{ path: "toolcalls.ts", content }];
  }),
});
