import { afterEach, describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GenContext } from "@metaobjectsdev/codegen-ts";
import { stringify } from "yaml";
import { wizardData } from "../../src/codegen/wizard-data-generator";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true })));

const text = { mastery: "MASTERY", quirk: "QUIRK", voice: "VOICE", method: "METHOD", refusal: "REFUSAL", closing: "CLOSING" };
const wizard = (id: string, bickersWith: string[], order: number) => ({
  id, name: id, title: "the Tested", technique: "t", techniqueBlurb: "b", bickersWith, usesSearch: false, order,
  defaultEnabled: false, thinkingLine: "is thinking…", ...text,
});

async function generate(...wizards: ReturnType<typeof wizard>[]): Promise<Record<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), "wizards-"));
  dirs.push(dir);
  for (const w of wizards) writeFileSync(join(dir, `${w.id}.yaml`), stringify(w));
  const files = await wizardData(dir).generate({ entities: [], matches: () => true } as unknown as GenContext);
  return Object.fromEntries(files.map((f) => [f.path, f.content]));
}

describe("wizard-data generator", () => {
  it("stops on a rival who is no wizard, naming the wizard and the rival", async () => {
    await expect(generate(wizard("tally", ["lorekeper"], 1), wizard("lorekeeper", [], 2))).rejects.toThrow(
      'wizard-data: tally bickers with "lorekeper", who is no wizard',
    );
  });

  it("writes the text for the model to guild.ts and leaves it out of the browser's wizards.ts", async () => {
    const files = await generate(wizard("b", ["a"], 2), wizard("a", [], 1));
    for (const words of Object.values(text)) {
      expect(files["guild.ts"]).toContain(words);
      expect(files["wizards.ts"]).not.toContain(words);
    }
    expect(files["wizards.ts"].indexOf('"id": "a"')).toBeLessThan(files["wizards.ts"].indexOf('"id": "b"'));
  });
});
