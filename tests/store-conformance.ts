import { describe, expect, it, vi } from "vitest";
import { readFrame, writeFrame } from "../src/codec.ts";
import {
  AlreadyRedeemedError,
  type BytKeyConnector,
  decode,
  getSchemaID,
  InvalidCodeError,
  InvalidTagError,
  mint,
} from "../src/index.ts";
import type {
  ListRedemptionsOptions,
  QueryableRedemptionStore,
  Redemption,
  RedemptionData,
} from "../src/redemption.ts";
import type { QueryableSchemaStore, Schema, SchemaDef } from "../src/schema.ts";

export const conformanceSecret: string = "a-test-secret-with-at-least-32-bytes";

export const conformanceSchemaDef: SchemaDef = {
  name: "reward",
  fields: [
    { name: "amount", kind: "int", bits: 16 },
    { name: "claimed", kind: "bool" },
    { name: "tier", kind: "enum", values: ["bronze", "silver", "gold"] },
  ],
};

export const conformanceSchema: Schema = {
  ...conformanceSchemaDef,
  id: getSchemaID(conformanceSchemaDef),
};

export const conformanceData: RedemptionData<SchemaDef> = {
  amount: 42,
  claimed: true,
  tier: "gold",
};

export const conformanceSameShapeSchemaDef: SchemaDef = {
  name: "voucher",
  fields: conformanceSchemaDef.fields,
};

export const conformanceOtherSchemaDef: SchemaDef = {
  name: "coupon",
  fields: [{ name: "percent", kind: "int", bits: 8 }],
};

export const conformanceOtherSchema: Schema = {
  ...conformanceOtherSchemaDef,
  id: getSchemaID(conformanceOtherSchemaDef),
};

/**
 * Flip one bit of the tag while keeping the id and payload.
 */
export function flipTagBit(schema: SchemaDef, code: string, bit: number): string {
  const frame = readFrame(schema, code);

  return writeFrame(schema, {
    id: frame.id,
    payload: frame.payload,
    tag: frame.tag ^ (1n << BigInt(bit)),
  });
}

/**
 * Compare two records by the documented list order: `redeemedAt`, then id.
 *
 * Deliberately independent of the connectors' own comparators: computing the
 * expectation with the same code under test would let a comparator regression
 * agree with itself instead of failing here.
 */
function compareByListOrder(a: Redemption<Schema>, b: Redemption<Schema>): number {
  const delta = a.redeemedAt.getTime() - b.redeemedAt.getTime();

  if (delta !== 0) {
    return delta;
  }

  if (a.id === b.id) {
    return 0;
  }

  return a.id < b.id ? -1 : 1;
}

/**
 * Redeem `count` distinct codes and return their records.
 */
async function redeemRecords<Extra>(
  store: QueryableRedemptionStore<Extra>,
  count: number,
): Promise<Array<Redemption<Schema, Extra>>> {
  const records: Array<Redemption<Schema, Extra>> = [];

  for (let index = 0; index < count; index += 1) {
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);
    records.push(await store.redeem(conformanceSchema, code, conformanceSecret));
  }

  return records;
}

function recordID(record: Redemption<Schema>): string {
  return record.id;
}

/**
 * A connector narrowed to the queryable stores the tests use.
 */
export interface ConformanceConnector<Extra = unknown> extends BytKeyConnector<Extra> {
  readonly schemaStore: QueryableSchemaStore;
  readonly redemptionStore: QueryableRedemptionStore<Extra>;
}

/**
 * Run the store contract against a connector.
 *
 * `create` returns a fresh, empty connector for each case. Keep it driver
 * specific: shared behavior lives here, while clone tricks, JSON encoding, and
 * connection lifecycle stay in each connector's own test file.
 */
export function runStoreConformance<Extra = unknown>(
  name: string,
  create: () => ConformanceConnector<Extra> | Promise<ConformanceConnector<Extra>>,
): void {
  describe(`${name} schema store`, () => {
    it("registers a schema and retrieves it by id", async () => {
      const { schemaStore } = await create();

      await schemaStore.registerSchema(conformanceSchemaDef);
      const schema = await schemaStore.getByID(conformanceSchema.id);

      expect(schema).not.toBeNull();
      expect(schema?.id).toBe(conformanceSchema.id);
      expect(schema?.name).toBe(conformanceSchema.name);
      expect(schema?.fields).toEqual(conformanceSchema.fields);
    });

    it("treats repeated registration of the same schema as a no-op", async () => {
      const { schemaStore } = await create();

      await schemaStore.registerSchema(conformanceSchemaDef);
      await schemaStore.registerSchema(conformanceSchemaDef);

      const schemas = await schemaStore.listSchemas();
      expect(schemas).toHaveLength(1);
      expect(schemas[0]?.id).toBe(conformanceSchema.id);
    });

    it("returns null when looking up a missing schema id", async () => {
      const { schemaStore } = await create();

      await expect(schemaStore.getByID("missing")).resolves.toBeNull();
    });

    it("lists registered schemas and finds them by name", async () => {
      const { schemaStore } = await create();

      await schemaStore.registerSchema(conformanceSchemaDef);
      await schemaStore.registerSchema(conformanceOtherSchemaDef);
      await schemaStore.registerSchema(conformanceSameShapeSchemaDef);

      const schemas = await schemaStore.listSchemas();
      expect(schemas.map((schema) => schema.id).toSorted()).toEqual(
        [
          conformanceSchema.id,
          conformanceOtherSchema.id,
          getSchemaID(conformanceSameShapeSchemaDef),
        ].toSorted(),
      );

      const rewards = await schemaStore.findSchemasByName(conformanceSchema.name);
      expect(rewards).toHaveLength(1);
      expect(rewards[0]?.id).toBe(conformanceSchema.id);
      await expect(schemaStore.findSchemasByName("missing")).resolves.toEqual([]);
    });
  });

  describe(`${name} redemption store`, () => {
    it("verifies a minted code, persists it, and reads it back", async () => {
      const { redemptionStore } = await create();
      const code = mint(conformanceSchema, conformanceData, conformanceSecret);
      const { id } = decode(conformanceSchema, code);

      await expect(redemptionStore.isRedeemed(id)).resolves.toBe(false);

      const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret);

      expect(record.id).toBe(id);
      expect(record.schemaID).toBe(conformanceSchema.id);
      expect(record.data).toEqual(conformanceData);
      expect(record.redeemedAt).toBeInstanceOf(Date);

      await expect(redemptionStore.isRedeemed(id)).resolves.toBe(true);
      await expect(redemptionStore.getRedemption(id, conformanceSchema)).resolves.toEqual(record);
      await expect(redemptionStore.getRedemption(id, conformanceOtherSchema)).resolves.toBeNull();
      await expect(redemptionStore.getRedemption("missing", conformanceSchema)).resolves.toBeNull();
      await expect(redemptionStore.getRedemptionByID(id)).resolves.toEqual(record);
      await expect(redemptionStore.listRedemptions()).resolves.toEqual([record]);
    });

    it("round-trips optional extra metadata, including null", async () => {
      const { redemptionStore } = await create();
      const extra = { note: "first redemption" };
      const code = mint(conformanceSchema, conformanceData, conformanceSecret);
      const nullCode = mint(conformanceSchema, conformanceData, conformanceSecret);

      const record = await redemptionStore.redeem(
        conformanceSchema,
        code,
        conformanceSecret,
        extra as Extra,
      );

      expect(record.extra).toEqual(extra);
      await expect(
        redemptionStore.getRedemption(record.id, conformanceSchema),
      ).resolves.toMatchObject({ extra });
      await expect(redemptionStore.getRedemptionByID(record.id)).resolves.toMatchObject({ extra });

      const withNull = await redemptionStore.redeem(
        conformanceSchema,
        nullCode,
        conformanceSecret,
        null as Extra,
      );

      expect(withNull.extra).toBeNull();
      await expect(redemptionStore.getRedemptionByID(withNull.id)).resolves.toMatchObject({
        extra: null,
      });
    });

    it("omits extra from the record when it is not supplied", async () => {
      const { redemptionStore } = await create();
      const code = mint(conformanceSchema, conformanceData, conformanceSecret);

      const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret);
      const stored = await redemptionStore.getRedemptionByID(record.id);

      expect(Object.hasOwn(record, "extra")).toBe(false);
      expect(Object.hasOwn(stored ?? {}, "extra")).toBe(false);
    });

    it("accepts a raw schema definition like a stored schema", async () => {
      const { redemptionStore } = await create();
      const code = mint(conformanceSchemaDef, conformanceData, conformanceSecret);

      const record = await redemptionStore.redeem(conformanceSchemaDef, code, conformanceSecret);

      expect(record.schemaID).toBe(conformanceSchema.id);
      expect(record.data).toEqual(conformanceData);
    });

    it("rejects a second redemption with AlreadyRedeemedError and keeps the first record", async () => {
      const { redemptionStore } = await create();
      const code = mint(conformanceSchema, conformanceData, conformanceSecret);
      const first = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret);

      const duplicate = redemptionStore.redeem(conformanceSchema, code, conformanceSecret);

      await expect(duplicate).rejects.toBeInstanceOf(AlreadyRedeemedError);
      await expect(duplicate).rejects.toMatchObject({ id: first.id });
      await expect(redemptionStore.getRedemptionByID(first.id)).resolves.toEqual(first);
      await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(1);
    });

    it("lets exactly one of several concurrent redemptions succeed", async () => {
      const { redemptionStore } = await create();
      const code = mint(conformanceSchema, conformanceData, conformanceSecret);
      const { id } = decode(conformanceSchema, code);

      const settled = await Promise.allSettled([
        redemptionStore.redeem(conformanceSchema, code, conformanceSecret),
        redemptionStore.redeem(conformanceSchema, code, conformanceSecret),
        redemptionStore.redeem(conformanceSchema, code, conformanceSecret),
      ]);

      expect(settled.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      const failures = settled.filter((outcome) => outcome.status === "rejected");
      expect(failures).toHaveLength(2);
      for (const failure of failures) {
        expect(failure.status === "rejected" ? failure.reason : null).toBeInstanceOf(
          AlreadyRedeemedError,
        );
      }

      await expect(redemptionStore.getRedemptionByID(id)).resolves.toMatchObject({
        id,
        data: conformanceData,
      });
      await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(1);
    });

    it("returns copies so caller mutation cannot corrupt the stored record", async () => {
      const { redemptionStore } = await create();
      const code = mint(conformanceSchema, conformanceData, conformanceSecret);
      const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret);
      const redeemedYear = record.redeemedAt.getUTCFullYear();

      (record.data as { amount: number }).amount = 1;
      record.redeemedAt.setUTCFullYear(1999);

      const reread = await redemptionStore.getRedemption(record.id, conformanceSchema);
      expect(reread?.data).toEqual(conformanceData);
      expect(reread?.redeemedAt).not.toBe(record.redeemedAt);
      expect(reread?.redeemedAt.getUTCFullYear()).toBe(redeemedYear);
    });

    it("orders redemptions by redeemedAt with the id tie-break, ascending by default", async () => {
      const { redemptionStore } = await create();
      const redeemed = await redeemRecords(redemptionStore, 3);

      const listed = await redemptionStore.listRedemptions();
      const explicit = await redemptionStore.listRedemptions({ order: "asc" });

      expect(listed).toEqual(redeemed.toSorted(compareByListOrder));
      expect(explicit).toEqual(listed);
    });

    it("lists redemptions in reverse order when asked for desc", async () => {
      const { redemptionStore } = await create();
      await redeemRecords(redemptionStore, 3);

      const ascending = await redemptionStore.listRedemptions({ order: "asc" });
      const descending = await redemptionStore.listRedemptions({ order: "desc" });

      expect(descending).toEqual(ascending.toReversed());
    });

    it("breaks redeemedAt ties by id in both directions", async () => {
      const { redemptionStore } = await create();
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

    it("pages redemptions with limit and offset after ordering", async () => {
      const { redemptionStore } = await create();
      await redeemRecords(redemptionStore, 4);

      const ids = (await redemptionStore.listRedemptions()).map(recordID);

      expect((await redemptionStore.listRedemptions({ limit: 2 })).map(recordID)).toEqual(
        ids.slice(0, 2),
      );
      expect((await redemptionStore.listRedemptions({ offset: 1 })).map(recordID)).toEqual(
        ids.slice(1),
      );
      expect(
        (await redemptionStore.listRedemptions({ limit: 2, offset: 2 })).map(recordID),
      ).toEqual(ids.slice(2, 4));
      await expect(redemptionStore.listRedemptions({ limit: 0 })).resolves.toEqual([]);
      await expect(redemptionStore.listRedemptions({ offset: ids.length })).resolves.toEqual([]);
      await expect(redemptionStore.listRedemptions({ offset: ids.length + 1 })).resolves.toEqual(
        [],
      );
    });

    it.each([
      { label: "negative limit", options: { limit: -1 } },
      { label: "fractional limit", options: { limit: 1.5 } },
      { label: "NaN limit", options: { limit: Number.NaN } },
      { label: "infinite limit", options: { limit: Number.POSITIVE_INFINITY } },
      { label: "negative offset", options: { offset: -1 } },
      { label: "fractional offset", options: { offset: 1.5 } },
      { label: "NaN offset", options: { offset: Number.NaN } },
      { label: "infinite offset", options: { offset: Number.NEGATIVE_INFINITY } },
      {
        label: "unknown order",
        options: { order: "sideways" } as unknown as ListRedemptionsOptions,
      },
    ])("rejects a $label with RangeError", async ({ options }) => {
      const { redemptionStore } = await create();

      await expect(redemptionStore.listRedemptions(options)).rejects.toBeInstanceOf(RangeError);
    });

    it("returns null when looking up a missing redemption id", async () => {
      const { redemptionStore } = await create();

      await expect(redemptionStore.getRedemption("missing", conformanceSchema)).resolves.toBeNull();
      await expect(redemptionStore.getRedemptionByID("missing")).resolves.toBeNull();
    });

    it("resolves the schema from a by-id record for support flows", async () => {
      const { schemaStore, redemptionStore } = await create();
      await schemaStore.registerSchema(conformanceSchemaDef);
      const code = mint(conformanceSchema, conformanceData, conformanceSecret);

      await redemptionStore.redeem(conformanceSchema, code, conformanceSecret);

      const record = await redemptionStore.getRedemptionByID(decode(conformanceSchema, code).id);
      if (record === null) {
        throw new Error("expected a stored redemption");
      }

      const schema = await schemaStore.getByID(record.schemaID);
      expect(schema?.id).toBe(conformanceSchema.id);
      expect(schema?.name).toBe(conformanceSchema.name);
    });

    it("rejects a hand-built schema id with InvalidTagError and writes nothing", async () => {
      const { redemptionStore } = await create();
      const code = mint(conformanceSchema, conformanceData, conformanceSecret);
      const forged = { name: "  ", fields: conformanceSchemaDef.fields, id: "f".repeat(32) };

      await expect(redemptionStore.redeem(forged, code, conformanceSecret)).rejects.toBeInstanceOf(
        InvalidTagError,
      );
      await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(0);
    });

    it("rejects a failed tag or malformed code and writes nothing", async () => {
      const { redemptionStore } = await create();
      const code = mint(conformanceSchema, conformanceData, conformanceSecret);
      const { id } = decode(conformanceSchema, code);

      await expect(
        redemptionStore.redeem(
          conformanceSchema,
          flipTagBit(conformanceSchema, code, 0),
          conformanceSecret,
        ),
      ).rejects.toBeInstanceOf(InvalidTagError);
      await expect(
        redemptionStore.redeem(conformanceSchema, "garbage", conformanceSecret),
      ).rejects.toBeInstanceOf(InvalidCodeError);

      await expect(redemptionStore.isRedeemed(id)).resolves.toBe(false);
      await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(0);
    });
  });

  describe(`${name} connector redeem proxy`, () => {
    it("verifies, stores, and reads back through the connector", async () => {
      const { schemaStore, redemptionStore, redeem } = await create();
      await schemaStore.registerSchema(conformanceSchemaDef);
      const extra = { note: "proxy redemption" };
      const code = mint(conformanceSchema, conformanceData, conformanceSecret);
      const { id } = decode(conformanceSchema, code);

      const record = await redeem(conformanceSchemaDef, code, conformanceSecret, extra as Extra);

      expect(record.id).toBe(id);
      expect(record.schemaID).toBe(conformanceSchema.id);
      expect(record.data).toEqual(conformanceData);
      expect(record.extra).toEqual(extra);
      await expect(redemptionStore.isRedeemed(id)).resolves.toBe(true);
      await expect(redemptionStore.getRedemptionByID(id)).resolves.toEqual(record);
    });

    it("rejects a replay through the connector and keeps the first record", async () => {
      const { redeem } = await create();
      const code = mint(conformanceSchema, conformanceData, conformanceSecret);

      const first = await redeem(conformanceSchema, code, conformanceSecret);

      const replay = redeem(conformanceSchema, code, conformanceSecret);

      await expect(replay).rejects.toBeInstanceOf(AlreadyRedeemedError);
      await expect(replay).rejects.toMatchObject({ id: first.id });
    });
  });
}
