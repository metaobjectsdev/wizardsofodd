import { describe, it, expect } from "vitest";
import { templateProvider } from "../src/render/generated/templates";

describe("templateProvider", () => {
  it("resolves wizards/system to non-empty Mustache", () => {
    const text = templateProvider.resolve("wizards/system");
    expect(text).toBeDefined();
    expect(text!.length).toBeGreaterThan(50);
    expect(text!).toContain("Your defining quirk: {{quirk}}");
  });

  it("returns undefined for unknown refs", () => {
    expect(templateProvider.resolve("wizards/nonexistent")).toBeUndefined();
  });

  it("has the two wizard and the two verdict templates", () => {
    for (const r of ["wizards/system", "wizards/user", "verdict/system", "verdict/user"]) {
      expect(templateProvider.resolve(r), `ref ${r}`).toBeDefined();
    }
  });
});
