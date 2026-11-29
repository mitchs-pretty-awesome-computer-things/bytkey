import { describe, expect, it } from "vitest";
import { decodeTimestamp } from "@mpact/mulsid";
import { decode, encode, InvalidCodeError } from "../src/index.ts";
import type { DataField, SchemaDef } from "../src/schema.ts";

const intSchema = {
  name: "int-only",
  fields: [
    { name: "first", kind: "int", bits: 8 },
    { name: "second", kind: "int", bits: 16 },
    { name: "third", kind: "int", bits: 32 },
  ],
} as const satisfies SchemaDef;

const boolSchema = {
  name: "bool-only",
  fields: [{ name: "enabled", kind: "bool" }],
} as const satisfies SchemaDef;

const enumSchema = {
  name: "enum-only",
  fields: [{ name: "tier", kind: "enum", values: ["bronze", "silver", "gold"] }],
} as const satisfies SchemaDef;

const mixedSchema = {
  name: "mixed",
  fields: [
    { name: "tier", kind: "enum", values: ["bronze", "silver", "gold", "platinum"] },
    { name: "amount", kind: "int", bits: 16 },
    { name: "claimed", kind: "bool" },
    { name: "store", kind: "int", bits: 8 },
  ],
} as const satisfies SchemaDef;

const codeAlphabet = /^[0-9A-Za-z]+$/;

const sampleTiers: ReadonlyArray<"bronze" | "silver" | "gold"> = ["bronze", "silver", "gold"];

describe("codec round-trip", () => {
  it("round-trips an int-only schema at its boundary values", () => {
    const data = { first: 255, second: 65535, third: 4294967295 };

    const encoded = encode(intSchema, data);
    const decoded = decode(intSchema, encoded.code);

    expect(encoded.code).toMatch(codeAlphabet);
    expect(decoded.id).toBe(encoded.id);
    expect(decoded.data).toEqual(data);
  });

  it("round-trips the smallest payload with a 21-character code", () => {
    const encoded = encode(boolSchema, { enabled: true });
    const decoded = decode(boolSchema, encoded.code);

    expect(encoded.code).toHaveLength(21);
    expect(encoded.id).toHaveLength(10);
    expect(decoded.id).toBe(encoded.id);
    expect(decoded.data).toEqual({ enabled: true });
  });

  it.each(sampleTiers)("round-trips the enum value %s", (tier) => {
    const encoded = encode(enumSchema, { tier });
    const decoded = decode(enumSchema, encoded.code);

    expect(decoded.data).toEqual({ tier });
  });

  it("round-trips a mixed schema", () => {
    const data = { tier: "platinum", amount: 4242, claimed: false, store: 7 } as const;

    const encoded = encode(mixedSchema, data);
    const decoded = decode(mixedSchema, encoded.code);

    expect(decoded.id).toBe(encoded.id);
    expect(decoded.data).toEqual(data);
  });

  it("round-trips a full 256-bit payload", () => {
    const schema: SchemaDef = {
      name: "full-width",
      fields: Array.from(
        { length: 8 },
        (_, index): DataField => ({ name: `int${index}`, kind: "int", bits: 32 }),
      ),
    };
    const data = Object.fromEntries(schema.fields.map((field) => [field.name, 4294967295]));

    const encoded = encode(schema, data);
    const decoded = decode(schema, encoded.code);

    expect(decoded.id).toBe(encoded.id);
    expect(decoded.data).toEqual(data);
  });

  it("decodes a code whose leading base62 digits are zero", () => {
    const decoded = decode(boolSchema, "0".repeat(21));

    expect(decoded).toEqual({ id: "0000000000", data: { enabled: false } });
  });

  it("generates a fresh monotonic id per code", () => {
    const first = encode(boolSchema, { enabled: true });
    const second = encode(boolSchema, { enabled: true });

    expect(first.id).not.toBe(second.id);
    expect(second.id > first.id).toBe(true);
  });

  it("decodes a code with any definition order of the same fields", () => {
    const reversed = {
      name: mixedSchema.name,
      fields: mixedSchema.fields.toReversed(),
    } as const satisfies SchemaDef;
    const data = { tier: "silver", amount: 12, claimed: true, store: 3 } as const;
    const encoded = encode(mixedSchema, data);

    expect(decode(reversed, encoded.code)).toEqual({ id: encoded.id, data });
  });

  it("round-trips a field named __proto__", () => {
    const protoSchema = {
      name: "proto-field",
      fields: [{ name: "__proto__", kind: "bool" }],
    } as const satisfies SchemaDef;
    const data = Object.fromEntries([["__proto__", true]]) as { readonly __proto__: boolean };

    const encoded = encode(protoSchema, data);
    const decoded = decode(protoSchema, encoded.code);

    expect(decoded.data).toEqual(data);
    expect(Object.hasOwn(decoded.data, "__proto__")).toBe(true);
  });

  it("decodes dashed, grouped, and whitespace-padded codes identically", () => {
    const data = { tier: "gold", amount: 100, claimed: true, store: 9 } as const;
    const { code, id } = encode(mixedSchema, data);
    const grouped = code.match(/.{1,4}/g)?.join("-") ?? code;
    const padded = `  ${grouped}\n\t`;

    expect(decode(mixedSchema, grouped)).toEqual({ id, data });
    expect(decode(mixedSchema, padded)).toEqual({ id, data });
  });
});

describe("decode with the wrong schema", () => {
  it("fails with InvalidCodeError when the code length cannot fit the schema", () => {
    const narrow = {
      name: "narrow",
      fields: [{ name: "value", kind: "int", bits: 8 }],
    } as const satisfies SchemaDef;
    const wide = {
      name: "wide",
      fields: [{ name: "value", kind: "int", bits: 32 }],
    } as const satisfies SchemaDef;

    const { code } = encode(narrow, { value: 1 });

    expect(() => decode(wide, code)).toThrow(InvalidCodeError);
  });

  it("yields different data for a same-width schema", () => {
    const original = {
      name: "original",
      fields: [
        { name: "left", kind: "int", bits: 8 },
        { name: "right", kind: "int", bits: 8 },
      ],
    } as const satisfies SchemaDef;
    const other = {
      name: "other",
      fields: [{ name: "combined", kind: "int", bits: 16 }],
    } as const satisfies SchemaDef;
    const data = { left: 200, right: 100 };
    const { code } = encode(original, data);

    expect(decode(other, code).data).not.toEqual(data);
  });
});

describe("tag handling", () => {
  it("ignores the tag when decoding", () => {
    const data = { tier: "gold", amount: 100, claimed: true, store: 9 } as const;
    const { code, id } = encode(mixedSchema, data);
    const tampered = raiseLowDigits(code);

    expect(tampered).not.toBe(code);
    expect(decode(mixedSchema, tampered)).toEqual({ id, data });
  });
});

describe("base62 alphabet", () => {
  // The codec keeps its own copy of MULSID's base62 alphabet, and a round-trip
  // cannot catch drift: parsing and re-encoding stay inverse under any order.
  // These cases read every one of the 62 digits on both sides, MULSID through
  // decodeTimestamp and the codec through decode, so a reorder fails here.
  const knownIDs: ReadonlyArray<readonly [string, number]> = [
    ["0123456780", 7743901356],
    ["9ABCDEFGH0", 4259145748527],
    ["IJKLMNOPQ0", 8510547595698],
    ["RSTUVWXYZ0", 12761949442878],
    ["abcdefghi0", 17013351290049],
    ["jklmnopqr0", 21264753137220],
    ["stuvwxyz00", 25516154984391],
  ];

  const knownCodes: ReadonlyArray<readonly [string, string, boolean]> = [
    ["00123456789ABCDEFGHIJ", "001SL0IuzA", true],
    ["0KLMNOPQRSTUVWXYZabcd", "0Sh5f0aGfR", false],
    ["0efghijklmnopqrstuvwx", "0vMiz0rcLi", false],
    ["0yz000000000000000000", "1O0vOtVLes", true],
  ];

  it("matches the MULSID digit order", () => {
    for (const [id, timestamp] of knownIDs) {
      expect(decodeTimestamp(id)).toBe(timestamp);
    }

    for (const [code, id, enabled] of knownCodes) {
      expect(decode(boolSchema, code)).toEqual({ id, data: { enabled } });
    }
  });
});

describe("malformed codes", () => {
  it.each([
    { label: "truncated", transform: (code: string) => code.slice(0, -1) },
    { label: "extended", transform: (code: string) => `${code}0` },
    { label: "invalid character", transform: (code: string) => `!${code.slice(1)}` },
    { label: "all placeholder digits", transform: (code: string) => "z".repeat(code.length) },
  ])("rejects a $label code", ({ transform }) => {
    const { code } = encode(boolSchema, { enabled: true });

    expect(() => decode(boolSchema, transform(code))).toThrow(InvalidCodeError);
  });

  it.each(["", "   ", "\t\n", "-", " - - "])("rejects the empty code %j", (code) => {
    expect(() => decode(boolSchema, code)).toThrow(InvalidCodeError);
  });

  it("rejects an enum index that the schema does not define", () => {
    const fourValues = {
      name: "four-values",
      fields: [{ name: "tier", kind: "enum", values: ["a", "b", "c", "d"] }],
    } as const satisfies SchemaDef;
    const threeValues = {
      name: "three-values",
      fields: [{ name: "tier", kind: "enum", values: ["a", "b", "c"] }],
    } as const satisfies SchemaDef;

    const { code } = encode(fourValues, { tier: "d" });

    expect(() => decode(threeValues, code)).toThrow(InvalidCodeError);
  });
});

describe("encode validation", () => {
  it("rejects payload values the schema cannot represent", () => {
    expect(() => encode(intSchema, { first: 256, second: 0, third: 0 })).toThrow(InvalidCodeError);
    expect(() => encode(intSchema, { first: -1, second: 0, third: 0 })).toThrow(InvalidCodeError);
    expect(() => encode(intSchema, { first: 1.5, second: 0, third: 0 })).toThrow(InvalidCodeError);
    expect(() => encode(boolSchema, { enabled: "yes" } as unknown as { enabled: boolean })).toThrow(
      InvalidCodeError,
    );
    expect(() => encode(enumSchema, { tier: "diamond" } as unknown as { tier: "bronze" })).toThrow(
      InvalidCodeError,
    );
  });

  it("rejects missing and unknown fields", () => {
    expect(() => encode(mixedSchema, {} as never)).toThrow(InvalidCodeError);
    expect(() =>
      encode(mixedSchema, {
        tier: "gold",
        amount: 1,
        claimed: true,
        store: 2,
        extra: 3,
      } as never),
    ).toThrow(InvalidCodeError);
  });

  it("rejects an unknown field kind with InvalidCodeError", () => {
    const unknownKind = {
      name: "unknown-kind",
      fields: [{ name: "value", kind: "date" }],
    } as unknown as SchemaDef;
    const { code } = encode(boolSchema, { enabled: true });

    expect(() => encode(unknownKind, { value: true } as never)).toThrow(InvalidCodeError);
    expect(() => decode(unknownKind, code)).toThrow(InvalidCodeError);
  });
});

describe("fuzz round-trip", () => {
  it("round-trips random schema payloads", () => {
    const random = createRandom(0x5eed);

    for (let iteration = 0; iteration < 200; iteration += 1) {
      const schema = createRandomSchema(random);
      const data = createRandomData(random, schema);

      const encoded = encode(schema, data);
      const decoded = decode(schema, encoded.code);

      expect(decoded.id).toBe(encoded.id);
      expect(decoded.data).toEqual(data);
      expect(encoded.code).toMatch(codeAlphabet);
    }
  });
});

/**
 * Replace the lowest ten base62 digits, the region that holds the tag.
 *
 * Ten digits cover the low 60 bits and `encode` writes a zero tag into the low
 * 64, so raising them cannot borrow into, or reorder, the id and payload bits.
 */
function raiseLowDigits(code: string): string {
  return `${code.slice(0, -10)}${"z".repeat(10)}`;
}

function createRandom(seed: number): () => number {
  let state = seed >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function randomInteger(random: () => number, minimum: number, maximum: number): number {
  return minimum + Math.floor(random() * (maximum - minimum + 1));
}

function createRandomSchema(random: () => number): SchemaDef {
  const fields: Array<DataField> = [];
  let remainingBits = 256;
  const fieldCount = randomInteger(random, 1, 6);

  for (let index = 0; index < fieldCount; index += 1) {
    const name = `f${index}`;
    const roll = random();

    if (roll < 0.45 && remainingBits >= 1) {
      const bits = randomInteger(random, 1, Math.min(32, remainingBits));
      fields.push({ name, kind: "int", bits });
      remainingBits -= bits;
      continue;
    }

    if (roll < 0.7 || remainingBits < 1) {
      if (remainingBits < 1) {
        continue;
      }
      fields.push({ name, kind: "bool" });
      remainingBits -= 1;
      continue;
    }

    const valueCount = randomInteger(random, 2, 8);
    const bits = Math.ceil(Math.log2(valueCount));
    if (bits > remainingBits) {
      fields.push({ name, kind: "bool" });
      remainingBits -= 1;
      continue;
    }

    fields.push({
      name,
      kind: "enum",
      values: Array.from({ length: valueCount }, (_, value) => `v${index}_${value}`),
    });
    remainingBits -= bits;
  }

  if (fields.length === 0) {
    fields.push({ name: "fallback", kind: "bool" });
  }

  return { name: "random", fields };
}

function createRandomData(
  random: () => number,
  schema: SchemaDef,
): Record<string, number | boolean | string> {
  const data: Record<string, number | boolean | string> = {};

  for (const field of schema.fields) {
    switch (field.kind) {
      case "int":
        data[field.name] = Math.floor(random() * 2 ** field.bits);
        break;
      case "bool":
        data[field.name] = random() < 0.5;
        break;
      case "enum":
        data[field.name] = field.values[Math.floor(random() * field.values.length)];
        break;
    }
  }

  return data;
}
