import { describe, expect, it } from "vitest";
import { StoreError } from "../src/connector.ts";
import { InMemorySchemaStore } from "../src/connectors/in-memory.ts";
import { getSchemaID } from "../src/index.ts";
import type { DataField, SchemaDef } from "../src/schema.ts";

const validSchema: SchemaDef = {
  name: "reward",
  fields: [
    { name: "amount", kind: "int", bits: 16 },
    { name: "claimed", kind: "bool" },
    { name: "tier", kind: "enum", values: ["bronze", "silver", "gold"] },
  ],
};

function intFields(count: number, bits: number): Array<DataField> {
  return Array.from({ length: count }, (_, index) => ({
    name: `int${index}`,
    kind: "int" as const,
    bits,
  }));
}

describe("schema registration validation", () => {
  it("registers a valid schema", async () => {
    const schemaStore = new InMemorySchemaStore();

    await schemaStore.registerSchema(validSchema);

    await expect(schemaStore.getByID(getSchemaID(validSchema))).resolves.toMatchObject(validSchema);
  });

  it("returns null for an unregistered schema id", async () => {
    const schemaStore = new InMemorySchemaStore();

    await expect(schemaStore.getByID(getSchemaID(validSchema))).resolves.toBeNull();
  });

  it("does not persist a rejected schema", async () => {
    const schemaStore = new InMemorySchemaStore();

    await expect(
      schemaStore.registerSchema({
        name: "   ",
        fields: [{ name: "amount", kind: "int", bits: 8 }],
      }),
    ).rejects.toThrow(StoreError);

    await expect(schemaStore.listSchemas()).resolves.toHaveLength(0);
  });

  it("accepts a mixed schema at the 256-bit payload limit", async () => {
    const schemaStore = new InMemorySchemaStore();

    await schemaStore.registerSchema({
      name: "full-width",
      fields: [
        ...intFields(7, 32),
        { name: "amount", kind: "int", bits: 29 },
        { name: "claimed", kind: "bool" },
        { name: "tier", kind: "enum", values: ["bronze", "silver", "gold"] },
      ],
    });

    await expect(schemaStore.listSchemas()).resolves.toHaveLength(1);
  });

  it.each(["", "   ", "\t\n"])("rejects the blank schema name %j", async (name) => {
    const schemaStore = new InMemorySchemaStore();

    await expect(
      schemaStore.registerSchema({
        name,
        fields: [{ name: "amount", kind: "int", bits: 8 }],
      }),
    ).rejects.toThrow(StoreError);
  });

  it("rejects a schema with no fields", async () => {
    const schemaStore = new InMemorySchemaStore();

    await expect(schemaStore.registerSchema({ name: "empty", fields: [] })).rejects.toThrow(
      StoreError,
    );
  });

  it("rejects duplicate field names", async () => {
    const schemaStore = new InMemorySchemaStore();

    await expect(
      schemaStore.registerSchema({
        name: "duplicate-fields",
        fields: [
          { name: "amount", kind: "int", bits: 8 },
          { name: "amount", kind: "bool" },
        ],
      }),
    ).rejects.toThrow(StoreError);
  });

  it.each(["", "1amount", "am-ount", "am ount"])("rejects the field name %j", async (name) => {
    const schemaStore = new InMemorySchemaStore();

    await expect(
      schemaStore.registerSchema({
        name: "invalid-field-name",
        fields: [{ name, kind: "int", bits: 8 }],
      }),
    ).rejects.toThrow(StoreError);
  });

  it.each(["_ok", "A"])("accepts the field name %s", async (name) => {
    const schemaStore = new InMemorySchemaStore();

    await schemaStore.registerSchema({
      name: "valid-field-name",
      fields: [{ name, kind: "bool" }],
    });

    await expect(schemaStore.listSchemas()).resolves.toHaveLength(1);
  });

  it.each([0, 33, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "8"])(
    "rejects int bits of %s",
    async (bits) => {
      const schemaStore = new InMemorySchemaStore();

      await expect(
        schemaStore.registerSchema({
          name: "invalid-int-bits",
          fields: [{ name: "amount", kind: "int", bits }],
        } as unknown as SchemaDef),
      ).rejects.toThrow(StoreError);
    },
  );

  it("rejects bool fields with extra metadata", async () => {
    const schemaStore = new InMemorySchemaStore();
    const field = { name: "claimed", kind: "bool", bits: 1 } as unknown as DataField;

    await expect(
      schemaStore.registerSchema({
        name: "extra-metadata",
        fields: [field],
      }),
    ).rejects.toThrow(StoreError);
  });

  it("rejects an enum with no values", async () => {
    const schemaStore = new InMemorySchemaStore();

    await expect(
      schemaStore.registerSchema({
        name: "enum-no-values",
        fields: [{ name: "tier", kind: "enum", values: [] }],
      }),
    ).rejects.toThrow(StoreError);
  });

  it("rejects an enum with a single value", async () => {
    const schemaStore = new InMemorySchemaStore();

    await expect(
      schemaStore.registerSchema({
        name: "enum-single-value",
        fields: [{ name: "tier", kind: "enum", values: ["gold"] }],
      }),
    ).rejects.toThrow(StoreError);
  });

  it("rejects an enum with duplicate values", async () => {
    const schemaStore = new InMemorySchemaStore();

    await expect(
      schemaStore.registerSchema({
        name: "enum-duplicate-values",
        fields: [{ name: "tier", kind: "enum", values: ["gold", "gold"] }],
      }),
    ).rejects.toThrow(StoreError);
  });

  it("rejects an enum with an empty value", async () => {
    const schemaStore = new InMemorySchemaStore();

    await expect(
      schemaStore.registerSchema({
        name: "enum-empty-value",
        fields: [{ name: "tier", kind: "enum", values: ["", "gold"] }],
      }),
    ).rejects.toThrow(StoreError);
  });

  it.each([
    { label: "empty and blank", values: ["", "   "] },
    { label: "valid and blank", values: ["a", "   "] },
    { label: "blank and valid", values: ["\t\n", "a"] },
  ])("rejects enum values that are $label", async ({ values }) => {
    const schemaStore = new InMemorySchemaStore();

    await expect(
      schemaStore.registerSchema({
        name: "enum-blank-value",
        fields: [{ name: "tier", kind: "enum", values }],
      }),
    ).rejects.toThrow(StoreError);
  });

  it("rejects an unknown field kind", async () => {
    const schemaStore = new InMemorySchemaStore();
    const field = { name: "amount", kind: "float", bits: 8 } as unknown as DataField;

    await expect(
      schemaStore.registerSchema({
        name: "unknown-kind",
        fields: [field],
      }),
    ).rejects.toThrow(StoreError);
  });

  it("rejects a schema exceeding 256 payload bits", async () => {
    const schemaStore = new InMemorySchemaStore();

    await expect(
      schemaStore.registerSchema({
        name: "too-wide",
        fields: [...intFields(8, 32), { name: "claimed", kind: "bool" }],
      }),
    ).rejects.toThrow(StoreError);
  });

  it("counts enum values toward the payload bit limit", async () => {
    const schemaStore = new InMemorySchemaStore();

    await expect(
      schemaStore.registerSchema({
        name: "enum-too-wide",
        fields: [
          ...intFields(7, 32),
          { name: "amount", kind: "int", bits: 31 },
          { name: "tier", kind: "enum", values: ["bronze", "silver", "gold"] },
        ],
      }),
    ).rejects.toThrow(StoreError);
  });

  it("registers one stable id regardless of field order", async () => {
    const schemaStore = new InMemorySchemaStore();
    const reversed: SchemaDef = { name: validSchema.name, fields: validSchema.fields.toReversed() };

    await schemaStore.registerSchema(validSchema);
    await schemaStore.registerSchema(reversed);

    expect(getSchemaID(reversed)).toBe(getSchemaID(validSchema));

    const schemas = await schemaStore.listSchemas();
    expect(schemas).toHaveLength(1);
    expect(schemas[0]?.id).toBe(getSchemaID(validSchema));
  });
});
