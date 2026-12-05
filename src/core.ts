/**
 * Minting and verification for authenticated codes.
 *
 * A code is authenticated against a schema and a shared secret. The schema
 * binds the code to the definition it was minted for, so a code minted for one
 * schema fails under another schema of the same shape.
 *
 * Verification fails closed with `InvalidCodeError` for malformed input or
 * {@link InvalidTagError} for a bad tag. An invalid raw schema definition
 * throws `StoreError` before the code is read.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { monotonicMULSID } from "@mpact/mulsid";
import {
  type CodeFrame,
  type DecodedCode,
  TAG_BITS,
  packData,
  readFrame,
  unpackData,
  writeFrame,
} from "./codec.ts";
import { InvalidTagError } from "./errors.ts";
import type { RedemptionData } from "./redemption.ts";
import type { SchemaDef } from "./schema.ts";
import { resolveSchemaID } from "./util/schema.ts";
import { withMinDelay } from "./util/timing.ts";

/** Number of tag bytes carried in a code. */
const TAG_BYTES = TAG_BITS / 8;

/**
 * Shared secret for minting and verifying codes.
 *
 * A string is encoded as UTF-8. Use at least 32 random bytes.
 */
export type Secret = Uint8Array | string;

/**
 * Options for {@link verify}.
 */
export interface VerifyOptions {
  /**
   * Minimum wall-clock time a verify call takes, in milliseconds. Defaults to
   * 0.
   *
   * The floor applies to success and both failure types. Must be a finite,
   * non-negative number; {@link verify} throws {@link RangeError} otherwise.
   */
  readonly minDelayMs?: number;
}

function normalizeSecret(secret: Secret): Uint8Array {
  return typeof secret === "string" ? new TextEncoder().encode(secret) : secret;
}

function toFixedWidthBytes(value: bigint, bitCount: number): Uint8Array {
  const bytes = new Uint8Array(Math.ceil(bitCount / 8));
  let remaining = value;

  for (let index = bytes.length - 1; index >= 0; index -= 1) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }

  return bytes;
}

function computeTag(
  secret: Uint8Array,
  schemaID: string,
  id: string,
  payload: bigint,
  payloadBits: number,
): bigint {
  const mac = createHmac("sha256", secret)
    .update(schemaID, "utf8")
    .update(id, "utf8")
    .update(toFixedWidthBytes(payload, payloadBits))
    .digest();
  let tag = 0n;

  for (const byte of mac.subarray(0, TAG_BYTES)) {
    tag = (tag << 8n) | BigInt(byte);
  }

  return tag;
}

/**
 * Mint a self-contained, authenticated code for schema data.
 *
 * The code carries a fresh id and binds to `schema` and the payload. Minting
 * is synchronous. A raw {@link SchemaDef} is validated at entry; a `Schema`
 * from a store is trusted.
 *
 * Throws `StoreError` for an invalid raw definition and `InvalidCodeError`
 * when the data cannot be represented.
 */
export function mint<T extends SchemaDef>(
  schema: T,
  data: RedemptionData<T>,
  secret: Secret,
): string {
  const schemaID = resolveSchemaID(schema);
  const packed = packData(schema, data);
  const id = monotonicMULSID();
  const tag = computeTag(normalizeSecret(secret), schemaID, id, packed.payload, packed.payloadBits);
  const frame: CodeFrame = { id, payload: packed.payload, tag };

  return writeFrame(schema, frame);
}

/**
 * Verify a code against its schema and secret, then decode it.
 *
 * Returns the embedded id and the decoded data only after the tag matches.
 * Dashes and whitespace are ignored, like in `decode`.
 *
 * Throws `InvalidCodeError` for malformed input and {@link InvalidTagError}
 * when the code is well formed but its tag does not match the schema and
 * secret. An invalid raw schema definition throws `StoreError`. When
 * {@link VerifyOptions.minDelayMs} is set, the call waits at least that long;
 * the floor does not apply to the `RangeError` for an invalid value. Passing
 * `null` for `options` uses the defaults.
 */
export async function verify<T extends SchemaDef>(
  schema: T,
  code: string,
  secret: Secret,
  options: VerifyOptions | null = {},
): Promise<DecodedCode<T>> {
  return withMinDelay(options?.minDelayMs, async () => {
    const schemaID = resolveSchemaID(schema);

    return verifyCode(schema, code, secret, schemaID);
  });
}

/**
 * Check a code's tag and decode it, with no timing floor.
 *
 * Uses the supplied `schemaID`, so callers must pass the id that matches
 * `schema`. The redeem path uses this to apply one floor for the whole
 * redemption instead of one per step.
 *
 * Throws `InvalidCodeError` for malformed input and {@link InvalidTagError}
 * when the tag does not match.
 */
export function verifyCode<T extends SchemaDef>(
  schema: T,
  code: string,
  secret: Secret,
  schemaID: string,
): DecodedCode<T> {
  const frame = readFrame(schema, code);
  const expected = computeTag(
    normalizeSecret(secret),
    schemaID,
    frame.id,
    frame.payload,
    frame.payloadBits,
  );
  const matches = timingSafeEqual(
    toFixedWidthBytes(frame.tag, TAG_BITS),
    toFixedWidthBytes(expected, TAG_BITS),
  );

  if (!matches) {
    throw new InvalidTagError("Code tag does not match its schema and secret");
  }

  return { id: frame.id, data: unpackData(schema, frame.payload) };
}
