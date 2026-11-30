import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { readFrame, writeFrame } from "../src/codec.ts";
import { InMemoryRedemptionStore, inMemoryConnector } from "../src/connectors/in-memory.ts";
import {
  AlreadyRedeemedError,
  decode,
  getSchemaID,
  InvalidCodeError,
  InvalidTagError,
  mint,
  StoreError,
} from "../src/index.ts";
import type { Redemption, RedemptionData } from "../src/redemption.ts";
import type { Schema, SchemaDef } from "../src/schema.ts";

vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return { ...actual, setTimeout: vi.fn<typeof actual.setTimeout>(actual.setTimeout) };
});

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

/**
 * A function-valued extra payload, which structured cloning cannot copy.
 */
const uncloneableRun = (): number => 42;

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

  it("lets exactly one of two concurrent redemptions succeed", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const { id } = decode(testSchema, code);

    const settled = await Promise.allSettled([
      redemptionStore.redeem(testSchema, code, secret),
      redemptionStore.redeem(testSchema, code, secret),
    ]);

    expect(settled.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(settled.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);

    const failed = settled.find((outcome) => outcome.status === "rejected");
    expect(failed?.status === "rejected" ? failed.reason : null).toBeInstanceOf(
      AlreadyRedeemedError,
    );

    const stored = await redemptionStore.getRedemptionByID(id);
    expect(stored?.id).toBe(id);
    expect(stored?.data).toEqual(testData);
    await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(1);
  });

  it("returns copies so caller mutation cannot corrupt the stored record", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const record = await redemptionStore.redeem(testSchema, code, secret);
    const redeemedYear = record.redeemedAt.getUTCFullYear();

    (record.data as { amount: number }).amount = 1;
    record.redeemedAt.setUTCFullYear(1999);

    const reread = await redemptionStore.getRedemption(record.id, testSchema);
    expect(reread?.data).toEqual(testData);
    expect(reread?.redeemedAt).not.toBe(record.redeemedAt);
    expect(reread?.redeemedAt.getUTCFullYear()).toBe(redeemedYear);
    await expect(redemptionStore.getRedemptionByID(record.id)).resolves.toMatchObject({
      data: testData,
    });
    await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(1);
  });

  it("round-trips optional extra metadata through redemption", async () => {
    const { redemptionStore } = await inMemoryConnector<{ readonly note: string } | null>();
    const extra = { note: "first redemption" };
    const code = mint(testSchema, testData, secret);
    const nullCode = mint(testSchema, testData, secret);

    const record = await redemptionStore.redeem(testSchema, code, secret, extra);

    expect(record.extra).toEqual(extra);

    const lookedUp = await redemptionStore.getRedemption(record.id, testSchema);
    expect(lookedUp?.extra).toEqual(extra);

    const byID = await redemptionStore.getRedemptionByID(record.id);
    expect(byID?.extra).toEqual(extra);

    const withNull = await redemptionStore.redeem(testSchema, nullCode, secret, null);

    expect(withNull.extra).toBeNull();
    expect(Object.hasOwn(withNull, "extra")).toBe(true);
    await expect(redemptionStore.getRedemptionByID(withNull.id)).resolves.toMatchObject({
      extra: null,
    });
  });

  it("omits extra from the record when it is not supplied", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);

    const record = await redemptionStore.redeem(testSchema, code, secret);

    expect(Object.hasOwn(record, "extra")).toBe(false);
    expect(Object.hasOwn((await redemptionStore.getRedemptionByID(record.id)) ?? {}, "extra")).toBe(
      false,
    );
  });

  it("copies extra on write and read so caller mutation cannot corrupt the store", async () => {
    const { redemptionStore } = await inMemoryConnector<{ note: string }>();
    const extra = { note: "original" };
    const code = mint(testSchema, testData, secret);

    const record = await redemptionStore.redeem(testSchema, code, secret, extra);

    extra.note = "mutated after redeem";

    expect(record.extra).not.toBe(extra);
    expect(record.extra).toEqual({ note: "original" });

    if (record.extra !== undefined) {
      record.extra.note = "mutated through the record";
    }

    const reread = await redemptionStore.getRedemption(record.id, testSchema);
    expect(reread?.extra).toEqual({ note: "original" });
    await expect(redemptionStore.getRedemptionByID(record.id)).resolves.toMatchObject({
      extra: { note: "original" },
    });
  });

  it("shares extra payloads that cannot be cloned", async () => {
    const { redemptionStore } = await inMemoryConnector<{ readonly run: () => number }>();
    const extra = { run: uncloneableRun };
    const code = mint(testSchema, testData, secret);

    const record = await redemptionStore.redeem(testSchema, code, secret, extra);

    expect(record.extra?.run()).toBe(42);

    const reread = await redemptionStore.getRedemptionByID(record.id);
    expect(reread?.extra).toBe(extra);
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

  it("trusts a hand-built schema id instead of validating its definition", async () => {
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const forged = { name: "  ", fields: testSchemaDef.fields, id: "f".repeat(32) };

    await expect(redemptionStore.redeem(forged, code, secret)).rejects.toBeInstanceOf(
      InvalidTagError,
    );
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

  it("never reaches persistence when verification fails", async () => {
    const store = new CountingRedemptionStore();
    const code = mint(testSchema, testData, secret);

    await expect(
      store.redeem(testSchema, flipTagBit(testSchema, code, 0), secret),
    ).rejects.toBeInstanceOf(InvalidTagError);
    await expect(store.redeem(sameShapeSchemaDef, code, secret)).rejects.toBeInstanceOf(
      InvalidTagError,
    );
    await expect(store.redeem(testSchema, "garbage", secret)).rejects.toBeInstanceOf(
      InvalidCodeError,
    );

    expect(store.persistCalls).toBe(0);
    await expect(store.listRedemptions()).resolves.toHaveLength(0);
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
    await expect(
      redemptionStore.redeem(testSchema, "garbage", secret, undefined, null),
    ).rejects.toBeInstanceOf(InvalidCodeError);
  });

  it("floors the whole redeem path exactly once per call", async () => {
    const sleepMock = vi.mocked(sleep);
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    const tampered = flipTagBit(testSchema, code, 0);

    sleepMock.mockClear();
    const successStart = performance.now();
    await redemptionStore.redeem(testSchema, code, secret, undefined, { minDelayMs: floorMs });
    const successElapsed = performance.now() - successStart;
    const successSleepMs = totalSleepMs();

    sleepMock.mockClear();
    const tagStart = performance.now();
    await expect(
      redemptionStore.redeem(testSchema, tampered, secret, undefined, { minDelayMs: floorMs }),
    ).rejects.toBeInstanceOf(InvalidTagError);
    const tagElapsed = performance.now() - tagStart;
    const tagSleepMs = totalSleepMs();

    sleepMock.mockClear();
    const malformedStart = performance.now();
    await expect(
      redemptionStore.redeem(testSchema, "garbage", secret, undefined, { minDelayMs: floorMs }),
    ).rejects.toBeInstanceOf(InvalidCodeError);
    const malformedElapsed = performance.now() - malformedStart;
    const malformedSleepMs = totalSleepMs();

    sleepMock.mockClear();
    const repeatedStart = performance.now();
    await expect(
      redemptionStore.redeem(testSchema, code, secret, undefined, { minDelayMs: floorMs }),
    ).rejects.toBeInstanceOf(AlreadyRedeemedError);
    const repeatedElapsed = performance.now() - repeatedStart;
    const repeatedSleepMs = totalSleepMs();

    expect(successElapsed).toBeGreaterThanOrEqual(floorMs - timerToleranceMs);
    expect(tagElapsed).toBeGreaterThanOrEqual(floorMs - timerToleranceMs);
    expect(malformedElapsed).toBeGreaterThanOrEqual(floorMs - timerToleranceMs);
    expect(repeatedElapsed).toBeGreaterThanOrEqual(floorMs - timerToleranceMs);

    // A second floor would ask the timer to wait roughly twice as long.
    for (const sleptMs of [successSleepMs, tagSleepMs, malformedSleepMs, repeatedSleepMs]) {
      expect(sleptMs).toBeGreaterThan(0);
      expect(sleptMs).toBeLessThanOrEqual(floorMs + timerToleranceMs);
    }
    await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(1);
  });

  it("floors the StoreError for an invalid raw definition and writes nothing", async () => {
    const sleepMock = vi.mocked(sleep);
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    sleepMock.mockClear();
    const startedAt = performance.now();

    await expect(
      redemptionStore.redeem(
        { name: "  ", fields: testSchemaDef.fields },
        code,
        secret,
        undefined,
        { minDelayMs: floorMs },
      ),
    ).rejects.toBeInstanceOf(StoreError);

    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(floorMs - timerToleranceMs);
    expect(totalSleepMs()).toBeLessThanOrEqual(floorMs + timerToleranceMs);
    await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(0);
  });

  it("rejects an invalid minDelayMs before an invalid schema definition", async () => {
    const sleepMock = vi.mocked(sleep);
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);
    sleepMock.mockClear();
    const invalidSchemaDef = { name: "  ", fields: testSchemaDef.fields };

    const error: unknown = await redemptionStore
      .redeem(invalidSchemaDef, code, secret, undefined, { minDelayMs: -1 })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(RangeError);
    expect(error).not.toBeInstanceOf(StoreError);
    expect(sleepMock).not.toHaveBeenCalled();
    await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(0);
  });

  it("does not sleep when no floor is set", async () => {
    const sleepMock = vi.mocked(sleep);
    sleepMock.mockClear();
    const { redemptionStore } = await inMemoryConnector();
    const code = mint(testSchema, testData, secret);

    await redemptionStore.redeem(testSchema, code, secret);

    expect(sleepMock).not.toHaveBeenCalled();
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects the minDelayMs %s with RangeError before the timer and writes nothing",
    async (minDelayMs) => {
      const sleepMock = vi.mocked(sleep);
      sleepMock.mockClear();
      const { redemptionStore } = await inMemoryConnector();
      const code = mint(testSchema, testData, secret);

      await expect(
        redemptionStore.redeem(testSchema, code, secret, undefined, { minDelayMs }),
      ).rejects.toThrow(RangeError);

      expect(sleepMock).not.toHaveBeenCalled();
      await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(0);
    },
  );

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
 * Counts persistence calls so tests can prove verification runs first.
 */
class CountingRedemptionStore<Extra = unknown> extends InMemoryRedemptionStore<Extra> {
  persistCalls = 0;

  protected override async persistRedemption<T extends SchemaDef>(
    id: string,
    schemaID: string,
    data: RedemptionData<T>,
    extra?: Extra | undefined,
  ): Promise<Redemption<T, Extra>> {
    this.persistCalls += 1;

    return super.persistRedemption(id, schemaID, data, extra);
  }
}

/**
 * Total time the floor asked the timer to wait since the mock was last cleared.
 */
function totalSleepMs(): number {
  return vi.mocked(sleep).mock.calls.reduce((total, [delay]) => total + (delay ?? 0), 0);
}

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
