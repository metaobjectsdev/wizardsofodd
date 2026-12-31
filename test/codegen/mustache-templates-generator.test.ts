import { describe, it, expect } from "vitest";
import { mustacheTemplates } from "../../src/codegen/mustache-templates-generator";

describe("mustache-templates generator", () => {
  it("declares data/templates in inputs so incremental codegen and verify track edits", () => {
    expect(mustacheTemplates().inputs).toEqual(["data/templates"]);
  });
});
