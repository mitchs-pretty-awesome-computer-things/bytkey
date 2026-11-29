/**
 * Self-contained code codec.
 *
 * A code packs three parts into one bit stream:
 *
 * - a 60-bit MULSID code id;
 * - the payload, using the minimal bit width each schema field requires, with
 *   fields ordered by name in code-unit order;
 * - an opaque 64-bit tag reserved for the authentication layer.
 *
 * The stream is written as base62 with the MULSID alphabet and no padding
 * beyond what the base62 digits need. Dashes and whitespace are ignored on
 * input so grouped presentation is free.
 *
 * Decoding needs only the schema: it never touches a secret or a store. It also
 * never checks the tag, so it is a preview, not an authentication check. A code
 * decoded with the wrong schema either fails with {@link InvalidCodeError} when
 * its length cannot fit that schema, or yields different data. Treat decoded
 * data as untrusted until the authentication layer has verified the tag.
 */

import { monotonicMULSID } from "@mpact/mulsid";
import { InvalidCodeError } from "./connector.ts";
import type { RedemptionData } from "./redemption.ts";
import type { DataField, SchemaDef } from "./schema.ts";
import { canonicalizeFields, getFieldBits } from "./util/schema.ts";

/**
 * MULSID's base62 alphabet, in MULSID's digit order.
 *
 * @mpact/mulsid does not export its alphabet, so this copy must stay identical
 * to the one in that package. A change in its order would silently break every
 * embedded id.
 */
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = 62n;
const ID_BITS = 60;
const ID_LENGTH = 10;
const TAG_BITS = 64;

/**
 * Result of {@link encode}.
 */
export interface EncodedCode {
  /** The MULSID embedded in the code. */
  readonly id: string;

  /** The base62 code, without grouping separators. */
  readonly code: string;
}

/**
 * Result of {@link decode}.
 */
export interface DecodedCode<T extends SchemaDef> {
  /** The MULSID embedded in the code. */
  readonly id: string;

  /** Decoded field values, keyed by field name. */
  readonly data: RedemptionData<T>;
}

/**
 * Defensive type narrowing, not schema validation.
 *
 * `decode` accepts a raw definition with no store involved, so a hand-built one
 * must still fail with InvalidCodeError rather than leak a TypeError from
 * getFieldBits. Schemas are otherwise assumed valid: registerSchema owns names,
 * widths, enum values, and the total bit budget.
 */
function assertKnownKinds(fields: ReadonlyArray<DataField>): void {
  for (const field of fields) {
    if (field.kind !== "int" && field.kind !== "bool" && field.kind !== "enum") {
      throw new InvalidCodeError(
        `Field "${String((field as { readonly name?: unknown }).name)}" has an unknown kind`,
      );
    }
  }
}

function getPayloadBits(fields: ReadonlyArray<DataField>): number {
  return fields.reduce((total, field) => total + getFieldBits(field), 0);
}

function base62Width(bitCount: number): number {
  const maxValue = 1n << BigInt(bitCount);
  let capacity = 1n;
  let width = 0;

  while (capacity < maxValue) {
    capacity *= BASE;
    width += 1;
  }

  return width;
}

function encodeBase62(value: bigint, width: number): string {
  let remaining = value;
  let encoded = "";

  while (remaining > 0n) {
    const digit = Number(remaining % BASE);
    encoded = ALPHABET[digit] + encoded;
    remaining /= BASE;
  }

  if (encoded.length > width) {
    throw new InvalidCodeError(`Value does not fit in ${width} base62 characters`);
  }

  return encoded.padStart(width, ALPHABET[0]);
}

function decodeBase62(text: string): bigint {
  let value = 0n;

  for (const char of text) {
    const digit = ALPHABET.indexOf(char);
    if (digit === -1) {
      throw new InvalidCodeError(`Code contains the invalid character "${char}"`);
    }
    value = value * BASE + BigInt(digit);
  }

  return value;
}

function normalizeCode(code: string): string {
  const normalized = code.replace(/[-\s]/g, "");
  if (normalized.length === 0) {
    throw new InvalidCodeError("Code must not be empty");
  }

  return normalized;
}

function packFieldValue(field: DataField, value: unknown): bigint {
  switch (field.kind) {
    case "int": {
      const limit = 1n << BigInt(field.bits);
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 0 ||
        BigInt(value) >= limit
      ) {
        throw new InvalidCodeError(
          `Field "${field.name}" must be an integer from 0 to ${limit - 1n}`,
        );
      }
      return BigInt(value);
    }
    case "bool":
      if (typeof value !== "boolean") {
        throw new InvalidCodeError(`Field "${field.name}" must be a boolean`);
      }
      return value ? 1n : 0n;
    case "enum": {
      const index = typeof value === "string" ? field.values.indexOf(value) : -1;
      if (index === -1) {
        throw new InvalidCodeError(
          `Field "${field.name}" must be one of: ${field.values.join(", ")}`,
        );
      }
      return BigInt(index);
    }
    default:
      throw new InvalidCodeError(
        `Field "${String((field as { name?: unknown }).name)}" has an unknown kind`,
      );
  }
}

function packPayload(
  fields: ReadonlyArray<DataField>,
  data: Readonly<Record<string, unknown>>,
): bigint {
  const fieldNames = new Set(fields.map((field) => field.name));

  for (const name of Object.keys(data)) {
    if (!fieldNames.has(name)) {
      throw new InvalidCodeError(`Data contains unknown field "${name}"`);
    }
  }

  let packed = 0n;

  for (const field of fields) {
    if (!Object.hasOwn(data, field.name)) {
      throw new InvalidCodeError(`Data is missing field "${field.name}"`);
    }

    packed = (packed << BigInt(getFieldBits(field))) | packFieldValue(field, data[field.name]);
  }

  return packed;
}

function unpackFieldValue(field: DataField, value: number): number | boolean | string {
  switch (field.kind) {
    case "int":
      return value;
    case "bool":
      return value === 1;
    case "enum": {
      const decoded = field.values[value];
      if (decoded === undefined) {
        throw new InvalidCodeError(
          `Payload index ${value} is out of range for field "${field.name}"`,
        );
      }
      return decoded;
    }
    default:
      throw new InvalidCodeError(
        `Field "${String((field as { name?: unknown }).name)}" has an unknown kind`,
      );
  }
}

function unpackPayload(
  fields: ReadonlyArray<DataField>,
  payload: bigint,
): Record<string, number | boolean | string> {
  const data: Record<string, number | boolean | string> = {};
  let remaining = payload;

  for (let index = fields.length - 1; index >= 0; index -= 1) {
    const field = fields[index];
    const bits = getFieldBits(field);
    const mask = (1n << BigInt(bits)) - 1n;

    // Own-property definition, because a field named "__proto__" would hit the
    // inherited setter on a plain object and silently vanish.
    Object.defineProperty(data, field.name, {
      value: unpackFieldValue(field, Number(remaining & mask)),
      enumerable: true,
      writable: true,
      configurable: true,
    });
    remaining >>= BigInt(bits);
  }

  return data;
}

/**
 * Encode schema data into a self-contained code.
 *
 * Fields are packed in canonical name order. The id is a fresh monotonic
 * MULSID and the 64-bit tag is zero; the authentication layer owns real tags.
 *
 * Throws {@link InvalidCodeError} when the data cannot be represented.
 */
export function encode<T extends SchemaDef>(schema: T, data: RedemptionData<T>): EncodedCode {
  assertKnownKinds(schema.fields);
  const fields = canonicalizeFields(schema.fields);
  const payloadBits = getPayloadBits(fields);
  const payload = packPayload(fields, data as Readonly<Record<string, unknown>>);
  const id = monotonicMULSID();

  let packed = decodeBase62(id);
  packed = (packed << BigInt(payloadBits)) | payload;
  packed = (packed << BigInt(TAG_BITS)) | 0n;

  return {
    id,
    code: encodeBase62(packed, base62Width(ID_BITS + payloadBits + TAG_BITS)),
  };
}

/**
 * Decode a code using its schema, without a secret or a store.
 *
 * Dashes and whitespace are ignored, so grouped codes decode like plain ones.
 * The tag is ignored: this is an unauthenticated preview. A code minted for a
 * different schema either fails with {@link InvalidCodeError} or decodes to
 * different data.
 *
 * Throws {@link InvalidCodeError} for malformed input.
 */
export function decode<T extends SchemaDef>(schema: T, code: string): DecodedCode<T> {
  assertKnownKinds(schema.fields);
  const fields = canonicalizeFields(schema.fields);
  const payloadBits = getPayloadBits(fields);
  const normalized = normalizeCode(code);
  const totalBits = ID_BITS + payloadBits + TAG_BITS;
  const width = base62Width(totalBits);

  if (normalized.length !== width) {
    throw new InvalidCodeError(
      `Code must be ${width} characters after removing separators, got ${normalized.length}`,
    );
  }

  const packed = decodeBase62(normalized);
  if (packed >> BigInt(totalBits) !== 0n) {
    throw new InvalidCodeError("Code contains bits outside its schema payload");
  }

  const payloadMask = (1n << BigInt(payloadBits)) - 1n;
  const payload = (packed >> BigInt(TAG_BITS)) & payloadMask;
  const id = encodeBase62(packed >> BigInt(TAG_BITS + payloadBits), ID_LENGTH);

  return {
    id,
    data: unpackPayload(fields, payload) as unknown as RedemptionData<T>,
  };
}
