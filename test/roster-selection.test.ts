import { describe, it, expect } from "vitest";
import { GUILD } from "../src/personas/generated/guild";
import { defaultRoster, selectRoster } from "../src/council/roster-selection";

describe("defaultRoster", () => {
  it("excludes wizards whose defaultEnabled is false (filter logic)", () => {
    // A mixed fixture exercises both branches, whatever the live flags are.
    const mixed = [
      { ...GUILD[0], id: "a", defaultEnabled: true },
      { ...GUILD[0], id: "b", defaultEnabled: false },
      { ...GUILD[0], id: "c", defaultEnabled: true },
    ];
    const ids = defaultRoster(mixed).map((e) => e.id);
    expect(ids).toEqual(["a", "c"]);
  });

  it("returns only wizards whose defaultEnabled is true", () => {
    const ids = defaultRoster(GUILD).map((e) => e.id).sort();
    expect(ids).toEqual(["grumbel", "lorekeeper", "ozzimandias", "pib", "vexil"]);
  });

  it("preserves the guild order of the kept entries", () => {
    const kept = defaultRoster(GUILD);
    const fullOrder = GUILD.filter((e) => e.defaultEnabled).map((e) => e.id);
    expect(kept.map((e) => e.id)).toEqual(fullOrder);
  });
});

describe("selectRoster", () => {
  it("returns only the requested ids, in guild order", () => {
    const ids = selectRoster(GUILD, ["pib", "grumbel"]).map((e) => e.id);
    expect(ids).toEqual(["grumbel", "pib"]);
  });
  it("ignores unknown ids", () => {
    const ids = selectRoster(GUILD, ["grumbel", "nope"]).map((e) => e.id);
    expect(ids).toEqual(["grumbel"]);
  });
  it("includes a non-default wizard when explicitly selected", () => {
    const ids = selectRoster(GUILD, ["brik"]).map((e) => e.id);
    expect(ids).toEqual(["brik"]);
  });
  it("falls back to the default set when ids is undefined", () => {
    const ids = selectRoster(GUILD).map((e) => e.id).sort();
    expect(ids).toEqual(["grumbel", "lorekeeper", "ozzimandias", "pib", "vexil"]);
  });
  it("falls back to the default set when ids is empty or all-unknown", () => {
    expect(selectRoster(GUILD, []).map((e) => e.id).sort())
      .toEqual(["grumbel", "lorekeeper", "ozzimandias", "pib", "vexil"]);
    expect(selectRoster(GUILD, ["ghost"]).map((e) => e.id).sort())
      .toEqual(["grumbel", "lorekeeper", "ozzimandias", "pib", "vexil"]);
  });
});
