import { createHmac, timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { monotonicMULSID } from "@mpact/mulsid";
import { describe, expect, it, vi } from "vitest";
import { readFrame, writeFrame } from "../src/codec.ts";
import {
  decode,
  getSchemaID,
  InvalidCodeError,
  InvalidTagError,
  mint,
  StoreError,
  verify,
} from "../src/index.ts";
import type { Schema, SchemaDef } from "../src/schema.ts";

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    timingSafeEqual: vi.fn<typeof actual.timingSafeEqual>(actual.timingSafeEqual),
  };
});

vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return { ...actual, setTimeout: vi.fn<typeof actual.setTimeout>(actual.setTimeout) };
});

const fakeClock = vi.hoisted(() => ({ offsetMs: 0 }));

vi.mock("node:perf_hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:perf_hooks")>();
  return {
    ...actual,
    performance: {
      now: () => actual.performance.now() + fakeClock.offsetMs,
    } as unknown as typeof actual.performance,
  };
});

vi.mock("@mpact/mulsid", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mpact/mulsid")>();
  return {
    ...actual,
    monotonicMULSID: vi.fn<typeof actual.monotonicMULSID>(actual.monotonicMULSID),
  };
});

const secret = "a-test-secret-with-at-least-32-bytes";
const secretBytes = new TextEncoder().encode(secret);

const floorMs = 40;
const timerToleranceMs = 2;

const giftSchema = {
  name: "gift-card",
  fields: [
    { name: "amount", kind: "int", bits: 16 },
    { name: "tier", kind: "enum", values: ["bronze", "silver", "gold"] },
    { name: "claimed", kind: "bool" },
  ],
} as const satisfies SchemaDef;

const sameShapeSchema = {
  name: "loyalty-card",
  fields: giftSchema.fields,
} as const satisfies SchemaDef;

const giftData = { amount: 4200, tier: "gold", claimed: false } as const;

describe("mint and verify", () => {
  it("mints a code that verifies and decodes to the same data", async () => {
    const code = mint(giftSchema, giftData, secret);
    const preview = decode(giftSchema, code);

    expect(preview.data).toEqual(giftData);
    await expect(verify(giftSchema, code, secret)).resolves.toEqual({
      id: preview.id,
      data: giftData,
    });
  });

  it("accepts a registered schema and its definition interchangeably", async () => {
    const registered: Schema = { ...giftSchema, id: getSchemaID(giftSchema) };
    const code = mint(registered, giftData, secret);

    await expect(verify(giftSchema, code, secret)).resolves.toMatchObject({ data: giftData });
  });

  it("treats a string secret and its UTF-8 bytes alike", async () => {
    const fromString = mint(giftSchema, giftData, secret);
    const fromBytes = mint(giftSchema, giftData, secretBytes);

    await expect(verify(giftSchema, fromString, secretBytes)).resolves.toMatchObject({
      data: giftData,
    });
    await expect(verify(giftSchema, fromBytes, secret)).resolves.toMatchObject({ data: giftData });
  });

  it("accepts a short secret, because no minimum is enforced", async () => {
    const code = mint(giftSchema, giftData, "short");

    await expect(verify(giftSchema, code, "short")).resolves.toMatchObject({ data: giftData });
  });

  it("rejects a code with the wrong secret", async () => {
    const code = mint(giftSchema, giftData, secret);

    await expect(verify(giftSchema, code, "another-secret")).rejects.toThrow(InvalidTagError);
  });

  it("accepts grouped codes with dashes and whitespace", async () => {
    const code = mint(giftSchema, giftData, secret);
    const grouped = code.match(/.{1,4}/g)?.join("-") ?? code;

    await expect(verify(giftSchema, `  ${grouped}\n`, secret)).resolves.toMatchObject({
      data: giftData,
    });
  });

  it("validates a raw schema definition at entry", () => {
    expect(() => mint({ name: "  ", fields: giftSchema.fields }, giftData, secret)).toThrow(
      StoreError,
    );
  });

  it("validates a raw definition before reading the code, still applying the floor", async () => {
    const startedAt = performance.now();
    const invalid = { name: "  ", fields: giftSchema.fields };
    const error: unknown = await verify(invalid, "garbage", secret, {
      minDelayMs: floorMs,
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(StoreError);
    expect(error).not.toBeInstanceOf(InvalidCodeError);
    expect((error as Error).constructor).toBe(StoreError);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(floorMs - timerToleranceMs);
  });
});

describe("known-answer tag", () => {
  const katSecret = "known-answer-secret-0123456789";
  const katSchemaID = "0123456789abcdef0123456789abcdef";
  const katCodeID = "KATCODEID0";
  const katPayload = 0x1234n;
  const katTagHex = "d83d8741f31c9b5e";
  const katSchema = {
    id: katSchemaID,
    name: "kat",
    fields: [{ name: "amount", kind: "int", bits: 16 }],
  } as const satisfies Schema;
  const katData = { amount: 4660 } as const;

  it("embeds the first 8 bytes of an independent HMAC construction", async () => {
    vi.mocked(monotonicMULSID).mockReturnValueOnce(katCodeID);
    const code = mint(katSchema, katData, katSecret);
    const frame = readFrame(katSchema, code);
    const macInput = Buffer.concat([
      Buffer.from(katSchemaID, "utf8"),
      Buffer.from(katCodeID, "utf8"),
      Buffer.from([0x12, 0x34]),
    ]);
    const expectedTag = createHmac("sha256", katSecret).update(macInput).digest().subarray(0, 8);

    expect(frame.id).toBe(katCodeID);
    expect(frame.payload).toBe(katPayload);
    expect(expectedTag.toString("hex")).toBe(katTagHex);
    expect(frame.tag).toBe(BigInt(`0x${katTagHex}`));
    await expect(verify(katSchema, code, katSecret)).resolves.toEqual({
      id: katCodeID,
      data: katData,
    });
  });
});

describe("schema binding", () => {
  it("rejects a code minted for a same-shape schema under another schema", async () => {
    const code = mint(giftSchema, giftData, secret);

    expect(decode(sameShapeSchema, code).data).toEqual(giftData);
    await expect(verify(sameShapeSchema, code, secret)).rejects.toThrow(InvalidTagError);
  });
});

describe("tampering", () => {
  const tamperSchema = {
    name: "tamper",
    fields: [{ name: "amount", kind: "int", bits: 32 }],
  } as const satisfies SchemaDef;
  const tamperData = { amount: 123456 } as const;

  it("rejects a flipped payload bit with the id still intact", async () => {
    const code = mint(tamperSchema, tamperData, secret);
    const original = readFrame(tamperSchema, code);
    const tampered = flipPayloadBit(tamperSchema, code, 0);
    const decoded = decode(tamperSchema, tampered);

    expect(decoded.id).toBe(original.id);
    expect(decoded.data).not.toEqual(tamperData);
    await expect(verify(tamperSchema, tampered, secret)).rejects.toThrow(InvalidTagError);
  });

  it("rejects a flipped tag bit with the data still decoding", async () => {
    const code = mint(tamperSchema, tamperData, secret);
    const original = readFrame(tamperSchema, code);
    const tampered = flipTagBit(tamperSchema, code, 0);

    expect(decode(tamperSchema, tampered)).toEqual({ id: original.id, data: tamperData });
    await expect(verify(tamperSchema, tampered, secret)).rejects.toThrow(InvalidTagError);
  });
});

describe("malformed codes", () => {
  it.each([
    { label: "truncated", transform: (code: string) => code.slice(0, -1) },
    { label: "extended", transform: (code: string) => `${code}0` },
    { label: "invalid character", transform: (code: string) => `!${code.slice(1)}` },
    { label: "empty", transform: () => "" },
  ])("rejects a $label code with InvalidCodeError", async ({ transform }) => {
    const code = mint(giftSchema, giftData, secret);

    await expect(verify(giftSchema, transform(code), secret)).rejects.toThrow(InvalidCodeError);
  });
});

describe("tag comparison", () => {
  it("compares every tag through the constant-time primitive", async () => {
    const compare = vi.mocked(timingSafeEqual);
    compare.mockClear();
    const code = mint(giftSchema, giftData, secret);

    await verify(giftSchema, code, secret);
    await expect(verify(sameShapeSchema, code, secret)).rejects.toThrow(InvalidTagError);

    const calls = compare.mock.calls as ReadonlyArray<readonly [Uint8Array, Uint8Array]>;

    expect(calls).toHaveLength(2);
    for (const [received, expected] of calls) {
      expect(received).toHaveLength(8);
      expect(expected).toHaveLength(8);
    }
  });
});

describe("options", () => {
  it("treats null options like omitted options", async () => {
    const code = mint(giftSchema, giftData, secret);
    const tampered = flipTagBit(giftSchema, code, 0);

    await expect(verify(giftSchema, code, secret, null)).resolves.toMatchObject({ data: giftData });
    await expect(verify(giftSchema, tampered, secret, null)).rejects.toThrow(InvalidTagError);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects the minDelayMs %s with RangeError",
    async (minDelayMs) => {
      const sleepMock = vi.mocked(sleep);
      sleepMock.mockClear();
      const code = mint(giftSchema, giftData, secret);

      await expect(verify(giftSchema, code, secret, { minDelayMs })).rejects.toThrow(RangeError);
      expect(sleepMock).not.toHaveBeenCalled();
    },
  );
});

describe("minDelayMs", () => {
  it("floors the verify time on success and on every failure", async () => {
    const code = mint(giftSchema, giftData, secret);
    const tampered = flipTagBit(giftSchema, code, 0);
    const startedAt = performance.now();

    await verify(giftSchema, code, secret, { minDelayMs: floorMs });
    const successElapsed = performance.now() - startedAt;

    const tagStart = performance.now();
    await expect(verify(giftSchema, tampered, secret, { minDelayMs: floorMs })).rejects.toThrow(
      InvalidTagError,
    );
    const tagElapsed = performance.now() - tagStart;

    const malformedStart = performance.now();
    await expect(verify(giftSchema, "garbage", secret, { minDelayMs: floorMs })).rejects.toThrow(
      InvalidCodeError,
    );
    const malformedElapsed = performance.now() - malformedStart;

    expect(successElapsed).toBeGreaterThanOrEqual(floorMs - timerToleranceMs);
    expect(tagElapsed).toBeGreaterThanOrEqual(floorMs - timerToleranceMs);
    expect(malformedElapsed).toBeGreaterThanOrEqual(floorMs - timerToleranceMs);
  });

  it("never returns before a fractional floor", async () => {
    const fractionalFloorMs = floorMs + 0.5;
    const code = mint(giftSchema, giftData, secret);
    const startedAt = performance.now();

    await verify(giftSchema, code, secret, { minDelayMs: fractionalFloorMs });

    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(
      fractionalFloorMs - timerToleranceMs,
    );
  });

  it("caps each sleep and rechecks the deadline above the timer limit", async () => {
    const sleepMock = vi.mocked(sleep);
    const originalSleep = sleepMock.getMockImplementation();
    const largeFloorMs = 2_147_483_647 + 1_000;
    const delays: Array<number> = [];

    sleepMock.mockImplementation(((delay = 0) => {
      delays.push(delay);
      fakeClock.offsetMs += delay;
      return Promise.resolve();
    }) as typeof sleep);

    try {
      const code = mint(giftSchema, giftData, secret);

      await verify(giftSchema, code, secret, { minDelayMs: largeFloorMs });
    } finally {
      fakeClock.offsetMs = 0;
      if (originalSleep !== undefined) {
        sleepMock.mockImplementation(originalSleep);
      }
    }

    expect(delays).toHaveLength(2);
    expect(delays[0]).toBe(2_147_483_647);
    expect(delays[1]).toBeGreaterThan(900);
    expect(delays.every((delay) => delay <= 2_147_483_647)).toBe(true);
  });

  it("does not wait by default", async () => {
    const sleepMock = vi.mocked(sleep);
    sleepMock.mockClear();
    const code = mint(giftSchema, giftData, secret);

    await verify(giftSchema, code, secret);

    expect(sleepMock).not.toHaveBeenCalled();
  });
});

/**
 * Flip one bit of the payload while keeping the id and tag.
 *
 * Tampering at the frame level avoids base62 digit arithmetic, which carries
 * across the tag, payload, and id regions.
 */
function flipPayloadBit<T extends SchemaDef>(schema: T, code: string, bit: number): string {
  const frame = readFrame(schema, code);

  return writeFrame(schema, {
    id: frame.id,
    payload: frame.payload ^ (1n << BigInt(bit)),
    tag: frame.tag,
  });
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
