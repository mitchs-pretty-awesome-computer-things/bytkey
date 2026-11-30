import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { readFrame, writeFrame } from "../src/codec.ts";
import { inMemoryConnector } from "../src/connectors/in-memory.ts";
import {
  AlreadyRedeemedError,
  decode,
  getSchemaID,
  InvalidCodeError,
  InvalidTagError,
  mint,
} from "../src/index.ts";
import type { Schema, SchemaDef } from "../src/schema.ts";

const secret = "a-test-secret-with-at-least-32-bytes";
const floorMs = 40;
const timerToleranceMs = 2;

const testSchemaDef = {
  name: "reward",
  fields: [
    { name: "amount", kind: "int", bits: 16 },
    { name: "claimed", kind: "bool" },
    { name: "tier", kind: "enum", values: ["bronze", "silver", "gold"] },
  ],
} as const satisfies SchemaDef;

const testSchema = { ...testSchemaDef, id: getSchemaID(testSchemaDef) } as const satisfies Schema;

const testData = { amount: 42, claimed: true, tier: "gold" } as const;

const sameShapeSchemaDef = {
  name: "voucher",
  fields: testSchemaDef.fields,
} as const satisfies SchemaDef;

const otherSchemaDef = {
  name: "coupon",
  fields: [{ name: "percent", kind: "int", bits: 8 }],
} as const satisfies SchemaDef;

const otherSchema = { ...otherSchemaDef, id: getSchemaID(otherSchemaDef) } as const;

describe("InMemorySchemaStore", () => {
  it("registers a schema and retrieves it by id", async () => {
    const { schemaStore } = await inMemoryConnector();

    await schemaStore.registerSchema(testSchemaDef);
    const schema = await schemaStore.getByID(testSchema.id);

    expect(schema).not.toBeNull();
    expect(schema?.id).toBe(testSchema.id);
    expect(schema?.name).toBe(testSchema.name);
    expect(schema?.fields).toEqual(testSchema.fields);
  });

  it("treats repeated registration of the same schema as a no-op", async () => {
    const { schemaStore } = await inMemoryConnector();

    await schemaStore.registerSchema(testSchemaDef);
    await schemaStore.registerSchema(testSchemaDef);

    const schemas = await schemaStore.listSchemas();
    expect(schemas).toHaveLength(1);
    expect(schemas[0]?.id).toBe(testSchema.id);
  });

  it("returns null when looking up a missing schema id", async () => {
    const { schemaStore } = await inMemoryConnector();

    await expect(schemaStore.getByID("unknown-schema-id")).resolves.toBeNull();
  });
});

describe("InMemoryRedemptionStore", () => {
  it("verifies a minted code, persists it, and returns the record", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const { id } = decode(testSchema, code);

    const record = await redemptionStore.redeem(testSchema, code, secret);

    expect(record.id).toBe(id);
    expect(record.schemaID).toBe(testSchema.id);
    expect(record.data).toEqual(testData);
    expect(record.redeemedAt).toBeInstanceOf(Date);
    await expect(redemptionStore.getRedemption(id, testSchema)).resolves.toEqual(record);
  });

  it("accepts a raw schema definition like a stored schema", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchemaDef, testData, secret);

    const record = await redemptionStore.redeem(testSchemaDef, code, secret);

    expect(record.schemaID).toBe(testSchema.id);
    expect(record.data).toEqual(testData);
  });

  it("reports isRedeemed as false before redemption and true after", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const { id } = decode(testSchema, code);

    await expect(redemptionStore.isRedeemed(id)).resolves.toBe(false);

    await redemptionStore.redeem(testSchema, code, secret);

    await expect(redemptionStore.isRedeemed(id)).resolves.toBe(true);
  });

  it("rejects a second redemption with AlreadyRedeemedError and keeps the first record", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const first = await redemptionStore.redeem(testSchema, code, secret);

    const duplicate = redemptionStore.redeem(testSchema, code, secret);

    await expect(duplicate).rejects.toBeInstanceOf(AlreadyRedeemedError);
    await expect(duplicate).rejects.toMatchObject({ id: first.id });
    await expect(redemptionStore.getRedemptionByID(first.id)).resolves.toEqual(first);
    await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(1);
  });

  it("round-trips optional extra metadata through redemption", async () => {
    const { redemptionStore } = await inMemoryConnector<{ readonly note: string }>();
    const extra = { note: "first redemption" };
    const code = mint(testSchema, testData, secret);

    const record = await redemptionStore.redeem(testSchema, code, secret, extra);

    expect(record.extra).toEqual(extra);

    const lookedUp = await redemptionStore.getRedemption(record.id, testSchema);
    expect(lookedUp?.extra).toEqual(extra);

    const byID = await redemptionStore.getRedemptionByID(record.id);
    expect(byID?.extra).toEqual(extra);
  });

  it("rejects a code with the wrong secret with InvalidTagError and writes nothing", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const { id } = decode(testSchema, code);

    await expect(redemptionStore.redeem(testSchema, code, "another-secret")).rejects.toBeInstanceOf(
      InvalidTagError,
    );
    await expect(redemptionStore.isRedeemed(id)).resolves.toBe(false);
    await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(0);
  });

  it("rejects a tampered code with InvalidTagError and writes nothing", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const tampered = flipTagBit(testSchema, code, 0);
    const { id } = decode(testSchema, code);

    await expect(redemptionStore.redeem(testSchema, tampered, secret)).rejects.toBeInstanceOf(
      InvalidTagError,
    );
    await expect(redemptionStore.isRedeemed(id)).resolves.toBe(false);
    await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(0);
  });

  it("rejects a code minted for a different schema with InvalidTagError and writes nothing", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const { id } = decode(testSchema, code);

    await expect(redemptionStore.redeem(sameShapeSchemaDef, code, secret)).rejects.toBeInstanceOf(
      InvalidTagError,
    );
    await expect(redemptionStore.isRedeemed(id)).resolves.toBe(false);
    await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(0);
  });

  it.each([
    { label: "truncated", transform: (code: string) => code.slice(0, -1) },
    { label: "extended", transform: (code: string) => `${code}0` },
    { label: "invalid character", transform: (code: string) => `!${code.slice(1)}` },
    { label: "empty", transform: () => "" },
  ])("rejects a $label code with InvalidCodeError and writes nothing", async ({ transform }) => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);

    await expect(
      redemptionStore.redeem(testSchema, transform(code), secret),
    ).rejects.toBeInstanceOf(InvalidCodeError);
    await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(0);
  });

  it("treats null options like omitted options", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const tampered = flipTagBit(testSchema, code, 0);

    await expect(
      redemptionStore.redeem(testSchema, code, secret, undefined, null),
    ).resolves.toMatchObject({ data: testData });
    await expect(
      redemptionStore.redeem(testSchema, tampered, secret, undefined, null),
    ).rejects.toBeInstanceOf(InvalidTagError);
  });

  it("floors the whole redeem path when minDelayMs is set", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const tampered = flipTagBit(testSchema, code, 0);

    const successStart = performance.now();
    await redemptionStore.redeem(testSchema, code, secret, undefined, { minDelayMs: floorMs });
    const successElapsed = performance.now() - successStart;

    const failureStart = performance.now();
    await expect(
      redemptionStore.redeem(testSchema, tampered, secret, undefined, { minDelayMs: floorMs }),
    ).rejects.toBeInstanceOf(InvalidTagError);
    const failureElapsed = performance.now() - failureStart;

    expect(successElapsed).toBeGreaterThanOrEqual(floorMs - timerToleranceMs);
    expect(failureElapsed).toBeGreaterThanOrEqual(floorMs - timerToleranceMs);
  });

  it("rejects an invalid minDelayMs with RangeError before writing anything", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);

    await expect(
      redemptionStore.redeem(testSchema, code, secret, undefined, { minDelayMs: -1 }),
    ).rejects.toThrow(RangeError);
    await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(0);
  });

  it("returns null when looking up a missing redemption id", async () => {
    const { redemptionStore } = await inMemoryConnector();

    await expect(redemptionStore.getRedemption("missing", testSchema)).resolves.toBeNull();
  });

  it("returns null when the stored redemption belongs to a different schema", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);

    const record = await redemptionStore.redeem(testSchema, code, secret);

    await expect(redemptionStore.getRedemption(record.id, testSchema)).resolves.not.toBeNull();
    await expect(redemptionStore.getRedemption(record.id, otherSchema)).resolves.toBeNull();
    await expect(redemptionStore.isRedeemed(record.id)).resolves.toBe(true);
  });

  it("retrieves an untyped record by id without a schema", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const { id } = decode(testSchema, code);

    await redemptionStore.redeem(testSchema, code, secret);

    const record = await redemptionStore.getRedemptionByID(id);
    expect(record?.id).toBe(id);
    expect(record?.schemaID).toBe(testSchema.id);
    expect(record?.data).toEqual(testData);
  });

  it("returns null when looking up a missing redemption id without a schema", async () => {
    const { redemptionStore } = await inMemoryConnector();

    await expect(redemptionStore.getRedemptionByID("missing")).resolves.toBeNull();
  });

  it("resolves the schema from a by-id record for support flows", async () => {
    const { schemaStore, redemptionStore } = await inMemoryConnector({
      schemas: [testSchemaDef],
    });
    const code = mint(testSchema, testData, secret);

    await redemptionStore.redeem(testSchema, code, secret);

    const record = await redemptionStore.getRedemptionByID(decode(testSchema, code).id);
    if (record === null) {
      throw new Error("expected a stored redemption");
    }

    const schema = await schemaStore.getByID(record.schemaID);
    expect(schema?.id).toBe(testSchema.id);
    expect(schema?.name).toBe(testSchema.name);
  });
});

describe("inMemoryConnector factory", () => {
  it("pre-registers schemas supplied in options", async () => {
    const { schemaStore } = await inMemoryConnector({ schemas: [testSchemaDef] });

    const schema = await schemaStore.getByID(testSchema.id);
    expect(schema).not.toBeNull();
    expect(schema?.name).toBe(testSchema.name);
  });
});

/**
 * Flip one bit of the tag while keeping the id and payload.
 */
function flipTagBit<T extends SchemaDef>(schema: T, code: string, bit: number): string {
  const frame = readFrame(schema, code);

  return writeFrame(schema, {
    id: frame.id,
    payload: frame.payload,
    tag: frame.tag ^ (1n << BigInt(bit)),
  });
}
