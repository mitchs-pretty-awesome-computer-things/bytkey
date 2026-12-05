import { describe, expect, it, vi } from "vitest";
import { inMemoryConnector } from "../src/connectors/in-memory/connector.ts";
import { getSchemaID, mint } from "../src/index.ts";
import type { Schema, SchemaDef } from "../src/schema.ts";
import {
  conformanceData,
  conformanceSchema,
  conformanceSecret,
  runStoreConformance,
} from "./store-conformance.ts";

const testSchemaDef = {
  name: "reward",
  fields: [
    { name: "amount", kind: "int", bits: 16 },
    { name: "claimed", kind: "bool" },
    { name: "tier", kind: "enum", values: ["bronze", "silver", "gold"] },
  ],
} as const satisfies SchemaDef;

const testSchema = { ...testSchemaDef, id: getSchemaID(testSchemaDef) } as const satisfies Schema;

/**
 * A function-valued extra payload, which structured cloning cannot copy.
 */
const uncloneableRun = (): number => 42;

runStoreConformance("in-memory", async () => inMemoryConnector());

describe("InMemoryRedemptionStore extras", () => {
  it("round-trips optional extra metadata through redemption", async () => {
    const { redemptionStore } = await inMemoryConnector<{ readonly note: string } | null>();
    const extra = { note: "first redemption" };
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);
    const nullCode = mint(conformanceSchema, conformanceData, conformanceSecret);

    const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret, extra);

    expect(record.extra).toEqual(extra);

    const lookedUp = await redemptionStore.getRedemption(record.id, conformanceSchema);
    expect(lookedUp?.extra).toEqual(extra);

    const byID = await redemptionStore.getRedemptionByID(record.id);
    expect(byID?.extra).toEqual(extra);

    const withNull = await redemptionStore.redeem(
      conformanceSchema,
      nullCode,
      conformanceSecret,
      null,
    );

    expect(withNull.extra).toBeNull();
    expect(Object.hasOwn(withNull, "extra")).toBe(true);
    await expect(redemptionStore.getRedemptionByID(withNull.id)).resolves.toMatchObject({
      extra: null,
    });
  });

  it("omits extra from the record when it is not supplied", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);

    const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret);

    expect(Object.hasOwn(record, "extra")).toBe(false);
    expect(Object.hasOwn((await redemptionStore.getRedemptionByID(record.id)) ?? {}, "extra")).toBe(
      false,
    );
  });

  it("copies extra on write and read so caller mutation cannot corrupt the store", async () => {
    const { redemptionStore } = await inMemoryConnector<{ note: string }>();
    const extra = { note: "original" };
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);

    const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret, extra);

    extra.note = "mutated after redeem";

    expect(record.extra).not.toBe(extra);
    expect(record.extra).toEqual({ note: "original" });

    if (record.extra !== undefined) {
      record.extra.note = "mutated through the record";
    }

    const reread = await redemptionStore.getRedemption(record.id, conformanceSchema);
    expect(reread?.extra).toEqual({ note: "original" });
    await expect(redemptionStore.getRedemptionByID(record.id)).resolves.toMatchObject({
      extra: { note: "original" },
    });
  });

  it("shares extra payloads that cannot be cloned", async () => {
    const { redemptionStore } = await inMemoryConnector<{ readonly run: () => number }>();
    const extra = { run: uncloneableRun };
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);

    const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret, extra);

    expect(record.extra?.run()).toBe(42);

    const reread = await redemptionStore.getRedemptionByID(record.id);
    expect(reread?.extra).toBe(extra);
  });
});

describe("InMemoryRedemptionStore list ordering", () => {
  it("breaks redeemedAt ties by id in both directions", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const ids: Array<string> = [];

    vi.useFakeTimers({ toFake: ["Date"] });

    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

      for (let index = 0; index < 3; index += 1) {
        const code = mint(conformanceSchema, conformanceData, conformanceSecret);
        ids.push((await redemptionStore.redeem(conformanceSchema, code, conformanceSecret)).id);
      }
    } finally {
      vi.useRealTimers();
    }

    const ascending = (await redemptionStore.listRedemptions()).map((record) => record.id);
    const descending = (await redemptionStore.listRedemptions({ order: "desc" })).map(
      (record) => record.id,
    );

    expect(ascending).toEqual(ids.toSorted());
    expect(descending).toEqual(ids.toSorted().toReversed());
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
