import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { AbstractRedemptionStore } from "../src/connector.ts";
import {
  AlreadyRedeemedError,
  InvalidCodeError,
  InvalidTagError,
  mint,
  StoreError,
} from "../src/index.ts";
import type { Redemption, RedemptionData } from "../src/redemption.ts";
import type { Schema, SchemaDef } from "../src/schema.ts";
import {
  conformanceData,
  conformanceSameShapeSchemaDef,
  conformanceSchema,
  conformanceSchemaDef,
  conformanceSecret,
  flipTagBit,
} from "./store-conformance.ts";

vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return { ...actual, setTimeout: vi.fn<typeof actual.setTimeout>(actual.setTimeout) };
});

const floorMs = 40;
const timerToleranceMs = 2;

/**
 * Minimal store that only records inserted rows, so these cases exercise the
 * shared redeem path in {@link AbstractRedemptionStore} and nothing else.
 */
class RecordingRedemptionStore<Extra = unknown> extends AbstractRedemptionStore<Extra> {
  readonly #records = new Map<string, Redemption<Schema, Extra>>();
  persistCalls = 0;

  protected async persistRedemption<T extends SchemaDef>(
    id: string,
    schemaID: string,
    data: RedemptionData<T>,
    extra?: Extra | undefined,
  ): Promise<Redemption<T, Extra>> {
    this.persistCalls += 1;

    if (this.#records.has(id)) {
      throw new AlreadyRedeemedError(`Code ${id} has already been redeemed`, id);
    }

    const redemption = this.makeRedemption(id, schemaID, data, extra);
    this.#records.set(id, redemption);

    return redemption;
  }

  async isRedeemed(id: string): Promise<boolean> {
    return this.#records.has(id);
  }

  async getRedemptionByID(id: string): Promise<Redemption<Schema, Extra> | null> {
    return this.#records.get(id) ?? null;
  }

  async listRedemptions(): Promise<ReadonlyArray<Redemption<Schema, Extra>>> {
    return Array.from(this.#records.values());
  }
}

describe("AbstractRedemptionStore redeem", () => {
  it("never reaches persistence when verification fails", async () => {
    const store = new RecordingRedemptionStore();
    const code = mintCode();

    await expect(
      store.redeem(conformanceSchema, flipTagBit(conformanceSchema, code, 0), conformanceSecret),
    ).rejects.toBeInstanceOf(InvalidTagError);
    await expect(
      store.redeem(conformanceSameShapeSchemaDef, code, conformanceSecret),
    ).rejects.toBeInstanceOf(InvalidTagError);
    await expect(
      store.redeem(conformanceSchema, "garbage", conformanceSecret),
    ).rejects.toBeInstanceOf(InvalidCodeError);

    expect(store.persistCalls).toBe(0);
    await expect(store.listRedemptions()).resolves.toHaveLength(0);
  });

  it("treats null options like omitted options", async () => {
    const store = new RecordingRedemptionStore();
    const code = mintCode();
    const tampered = flipTagBit(conformanceSchema, code, 0);

    await expect(
      store.redeem(conformanceSchema, code, conformanceSecret, undefined, null),
    ).resolves.toMatchObject({ data: conformanceData });
    await expect(
      store.redeem(conformanceSchema, tampered, conformanceSecret, undefined, null),
    ).rejects.toBeInstanceOf(InvalidTagError);
    await expect(
      store.redeem(conformanceSchema, "garbage", conformanceSecret, undefined, null),
    ).rejects.toBeInstanceOf(InvalidCodeError);
  });

  it("floors the whole redeem path exactly once per call", async () => {
    const sleepMock = vi.mocked(sleep);
    const store = new RecordingRedemptionStore();
    const code = mintCode();
    const tampered = flipTagBit(conformanceSchema, code, 0);

    sleepMock.mockClear();
    const successStart = performance.now();
    await store.redeem(conformanceSchema, code, conformanceSecret, undefined, {
      minDelayMs: floorMs,
    });
    const successElapsed = performance.now() - successStart;
    const successSleepMs = totalSleepMs();

    sleepMock.mockClear();
    const tagStart = performance.now();
    await expect(
      store.redeem(conformanceSchema, tampered, conformanceSecret, undefined, {
        minDelayMs: floorMs,
      }),
    ).rejects.toBeInstanceOf(InvalidTagError);
    const tagElapsed = performance.now() - tagStart;
    const tagSleepMs = totalSleepMs();

    sleepMock.mockClear();
    const malformedStart = performance.now();
    await expect(
      store.redeem(conformanceSchema, "garbage", conformanceSecret, undefined, {
        minDelayMs: floorMs,
      }),
    ).rejects.toBeInstanceOf(InvalidCodeError);
    const malformedElapsed = performance.now() - malformedStart;
    const malformedSleepMs = totalSleepMs();

    sleepMock.mockClear();
    const repeatedStart = performance.now();
    await expect(
      store.redeem(conformanceSchema, code, conformanceSecret, undefined, { minDelayMs: floorMs }),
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
    await expect(store.listRedemptions()).resolves.toHaveLength(1);
  });

  it("floors the StoreError for an invalid raw definition and writes nothing", async () => {
    const sleepMock = vi.mocked(sleep);
    const store = new RecordingRedemptionStore();
    const code = mintCode();
    sleepMock.mockClear();
    const startedAt = performance.now();

    await expect(
      store.redeem(
        { name: "  ", fields: conformanceSchemaDef.fields },
        code,
        conformanceSecret,
        undefined,
        { minDelayMs: floorMs },
      ),
    ).rejects.toBeInstanceOf(StoreError);

    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(floorMs - timerToleranceMs);
    expect(totalSleepMs()).toBeLessThanOrEqual(floorMs + timerToleranceMs);
    await expect(store.listRedemptions()).resolves.toHaveLength(0);
  });

  it("rejects an invalid minDelayMs before an invalid schema definition", async () => {
    const sleepMock = vi.mocked(sleep);
    const store = new RecordingRedemptionStore();
    const code = mintCode();
    sleepMock.mockClear();
    const invalidSchemaDef = { name: "  ", fields: conformanceSchemaDef.fields };

    const error: unknown = await store
      .redeem(invalidSchemaDef, code, conformanceSecret, undefined, { minDelayMs: -1 })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(RangeError);
    expect(error).not.toBeInstanceOf(StoreError);
    expect(sleepMock).not.toHaveBeenCalled();
    await expect(store.listRedemptions()).resolves.toHaveLength(0);
  });

  it("does not sleep when no floor is set", async () => {
    const sleepMock = vi.mocked(sleep);
    sleepMock.mockClear();
    const store = new RecordingRedemptionStore();

    await store.redeem(conformanceSchema, mintCode(), conformanceSecret);

    expect(sleepMock).not.toHaveBeenCalled();
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects the minDelayMs %s with RangeError before the timer and writes nothing",
    async (minDelayMs) => {
      const sleepMock = vi.mocked(sleep);
      sleepMock.mockClear();
      const store = new RecordingRedemptionStore();

      await expect(
        store.redeem(conformanceSchema, mintCode(), conformanceSecret, undefined, { minDelayMs }),
      ).rejects.toThrow(RangeError);

      expect(sleepMock).not.toHaveBeenCalled();
      await expect(store.listRedemptions()).resolves.toHaveLength(0);
    },
  );
});

/**
 * Total time the floor asked the timer to wait since the mock was last cleared.
 */
function totalSleepMs(): number {
  return vi.mocked(sleep).mock.calls.reduce((total, [delay]) => total + (delay ?? 0), 0);
}

function mintCode(): string {
  return mint(conformanceSchema, conformanceData, conformanceSecret);
}
