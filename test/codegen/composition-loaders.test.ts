import { describe, it, expect } from "vitest";
import { makeRenderContext, type GenContext } from "@metaobjectsdev/codegen-ts";
import { MetaDataLoader, composeRegistry, coreProviders, isMetaObject } from "@metaobjectsdev/metadata";
import { compositionLoaders } from "../../codegen/generators/composition-loaders";

const MODEL = `
metadata:
  package: demo
  children:
    - object.entity:
        name: Order
        children:
          - source.rdb: { name: primary, kind: table, table: orders }
          - field.string: { name: id, required: true }
          - identity.primary: { name: pk, fields: ["id"] }
          - relationship.composition:
              name: items
              objectRef: OrderItem
              cardinality: many
    - object.entity:
        name: OrderItem
        children:
          - source.rdb: { name: primary, kind: table, table: order_items }
          - field.string: { name: orderId, required: true }
          - field.int: { name: ordinal, required: true }
          - identity.primary: { name: pk, fields: ["orderId", "ordinal"] }
          - identity.reference: { name: fkOrder, fields: ["orderId"], references: Order }
`;

async function generateWithTimers(generateTimers: boolean) {
  const registry = composeRegistry([...coreProviders]);
  const { root, errors } = await MetaDataLoader.fromString(MODEL, "yaml", { registry, strict: true });
  expect(errors).toEqual([]);
  if (generateTimers) {
    root.timers = { generate: true };
  }
  const entities = root.children().filter(isMetaObject);
  const config = { outDir: "generated", extStyle: "none" as const, dbImport: "./db", dialect: "sqlite" as const };
  const ctx: GenContext = {
    entities,
    loadedRoot: root,
    matches: () => true,
    config,
    renderContext: makeRenderContext({
      dialect: "sqlite",
      loadedRoot: root,
      outDir: "generated",
      extStyle: "none",
      dbImport: "./db",
      pkMap: new Map(),
      relationMap: new Map(),
    }),
    warn: () => {},
  };
  return compositionLoaders().generate(ctx);
}

describe("compositionLoaders generator", () => {
  it("wraps both findById and the child query with timed() when timers.generate is true", async () => {
    const [file] = await generateWithTimers(true);
    expect(file?.path).toBe("Order.queries.ts");
    expect(file?.content).toContain('import { timed } from "@metaobjectsdev/runtime-ts/timers";');
    expect(file?.content).toContain('return timed("demo::Order", "findById", async () => {');
    expect(file?.content).toContain('timed("demo::OrderItem", "findByOrderId", () => db.select().from(orderItems)');
  });

  it("emits no timer import or wrapper when timers.generate is off", async () => {
    const [file] = await generateWithTimers(false);
    expect(file?.path).toBe("Order.queries.ts");
    expect(file?.content).not.toContain("timed(");
    expect(file?.content).not.toContain("@metaobjectsdev/runtime-ts/timers");
  });
});
