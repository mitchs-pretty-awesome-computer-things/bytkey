import { timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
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

const secret = "a-test-secret-with-at-least-32-bytes";
const secretBytes = new TextEncoder().encode(secret);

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

  it("rejects a code with the wrong secret", async () => {
    const code = mint(giftSchema, giftData, secret);

    await expect(verify(giftSchema, code, "another-secret")).rejects.toThrow(InvalidTagError);
  });

  it("validates a raw schema definition at entry", () => {
    expect(() => mint({ name: "  ", fields: giftSchema.fields }, giftData, secret)).toThrow(
      StoreError,
    );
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

  it("rejects a flipped payload bit", async () => {
    const code = mint(tamperSchema, tamperData, secret);
    const tampered = replaceDigit(code, 14);

    expect(decode(tamperSchema, tampered).data).not.toEqual(tamperData);
    await expect(verify(tamperSchema, tampered, secret)).rejects.toThrow(InvalidTagError);
  });

  it("rejects a flipped tag bit", async () => {
    const code = mint(tamperSchema, tamperData, secret);
    const tampered = replaceDigit(code, 0);

    expect(decode(tamperSchema, tampered).data).toEqual(tamperData);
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

describe("minDelayMs", () => {
  const minDelayMs = 40;

  it("floors the verify time on success and on every failure", async () => {
    const code = mint(giftSchema, giftData, secret);
    const tampered = replaceDigit(code, 0);
    const startedAt = performance.now();

    await verify(giftSchema, code, secret, { minDelayMs });
    const successElapsed = performance.now() - startedAt;

    const tagStart = performance.now();
    await expect(verify(giftSchema, tampered, secret, { minDelayMs })).rejects.toThrow(
      InvalidTagError,
    );
    const tagElapsed = performance.now() - tagStart;

    const malformedStart = performance.now();
    await expect(verify(giftSchema, "garbage", secret, { minDelayMs })).rejects.toThrow(
      InvalidCodeError,
    );
    const malformedElapsed = performance.now() - malformedStart;

    expect(successElapsed).toBeGreaterThanOrEqual(minDelayMs - 2);
    expect(tagElapsed).toBeGreaterThanOrEqual(minDelayMs - 2);
    expect(malformedElapsed).toBeGreaterThanOrEqual(minDelayMs - 2);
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
 * Replace one base62 digit with a different one.
 *
 * Offset 0 changes only tag bits; larger offsets reach the payload. A
 * same-length substitution never carries into the id.
 */
function replaceDigit(code: string, offsetFromRight: number): string {
  const index = code.length - 1 - offsetFromRight;
  const replacement = code[index] === "0" ? "1" : "0";

  return `${code.slice(0, index)}${replacement}${code.slice(index + 1)}`;
}
