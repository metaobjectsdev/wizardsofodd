import { describe, it, expect } from "vitest";
import { WIZARDS, type WizardPromptField } from "../src/personas/generated/wizards";
import { GUILD } from "../src/personas/generated/guild";

describe("WIZARDS (generated from data/wizards/*.yaml)", () => {
  it("ids are unique", () => {
    const ids = WIZARDS.map((w) => w.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("the Lorekeeper is marked as the one who cites sources", () => {
    expect(WIZARDS.find((w) => w.id === "lorekeeper")?.usesSearch).toBe(true);
  });

  it("bickersWith references resolve to real wizard ids", () => {
    const ids = new Set(WIZARDS.map((w) => w.id));
    for (const w of WIZARDS) {
      const targets = (w.bickersWith ?? []) as readonly string[];
      for (const target of targets) {
        expect(ids).toContain(target);
      }
    }
  });

  it("ordering is deterministic (sorted by order then id)", () => {
    const sorted = [...WIZARDS].sort((a, b) => {
      const ao = a.order ?? Infinity, bo = b.order ?? Infinity;
      return ao !== bo ? ao - bo : a.id.localeCompare(b.id);
    });
    expect(WIZARDS).toEqual(sorted);
  });

  it("every wizard has a techniqueBlurb within the schema's maxLength", () => {
    for (const w of WIZARDS) {
      expect(typeof w.techniqueBlurb).toBe("string");
      expect(w.techniqueBlurb.length).toBeGreaterThan(0);
      expect(w.techniqueBlurb.length).toBeLessThanOrEqual(280);
    }
  });

  it("every wizard has a line to show while the visitor waits", () => {
    for (const w of WIZARDS) expect(w.thinkingLine, w.id).toBeTruthy();
  });

  it("every wizard declares defaultEnabled", () => {
    for (const w of WIZARDS) {
      expect(typeof w.defaultEnabled).toBe("boolean");
    }
  });

  it("the original five are defaultEnabled", () => {
    const on = WIZARDS.filter((w) => w.defaultEnabled).map((w) => w.id).sort();
    expect(on).toEqual(["grumbel", "lorekeeper", "ozzimandias", "pib", "vexil"]);
  });
});

const PROMPT_FIELDS: readonly WizardPromptField[] = ["mastery", "quirk", "voice", "method", "refusal", "closing", "portrait"];

describe("GUILD (the Worker's list)", () => {
  it("is WIZARDS, in the same order, plus the text written for the model", () => {
    expect(GUILD.map((w) => w.id)).toEqual(WIZARDS.map((w) => w.id));
    GUILD.forEach((w, i) => {
      expect(w).toMatchObject(WIZARDS[i]);
      for (const f of PROMPT_FIELDS.filter((f) => f !== "closing")) expect(w[f], `${w.id}.${f}`).toBeTruthy();
    });
  });

  it("the browser's list carries none of that text", () => {
    for (const w of WIZARDS) for (const f of PROMPT_FIELDS) expect(w).not.toHaveProperty(f);
  });
});
