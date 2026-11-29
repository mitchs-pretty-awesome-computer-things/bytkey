/**
 * Authenticated code minting and verification.
 *
 * A code is a codec bit stream whose 64-bit tag is the first 8 bytes of
 * `HMAC-SHA256(secret, schemaID || codeID || payload)`. The schema ID binds the
 * tag to the schema: it is MAC input, but it never travels inside the code, so
 * the verifier must supply the schema. A code minted for one schema fails under
 * another schema of the same shape, because the IDs differ.
 *
 * Secrets are symmetric and single per deployment: anyone holding the secret
 * can mint codes for any schema. Use at least 32 random bytes. Strings are
 * encoded as UTF-8, so a passphrase works but carries less entropy per
 * character than random bytes.
 *
 * The MAC input encodes the schema ID and code ID as UTF-8 and the payload as
 * big-endian bytes, padded to the schema's payload width, so another
 * implementation can reproduce a tag from the same three parts.
 *
 * For code input, `verify` fails closed: {@link InvalidCodeError} for malformed
 * input, {@link InvalidTagError} for a well-formed code with a bad tag, and
 * nothing else, so callers cannot use the failure shape as an oracle. An
 * invalid raw schema definition throws {@link StoreError} before the code is
 * read, and invalid options throw {@link RangeError}.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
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
import { InvalidTagError, validateSchemaDef } from "./connector.ts";
import type { RedemptionData } from "./redemption.ts";
import type { Schema, SchemaDef } from "./schema.ts";
import { getSchemaID } from "./util/schema.ts";

/** Number of tag bytes carried in a code. */
const TAG_BYTES = TAG_BITS / 8;

/**
 * Shared secret for minting and verifying codes.
 *
 * A string is encoded as UTF-8. Use at least 32 random bytes: the tag is a
 * truncated MAC, so a guessable secret makes forgery practical.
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
   * The floor applies to success and both failure types, so a slow response
   * tells a caller nothing about whether a guess was close. Raise it when
   * remote timing could reveal a wrong tag from a malformed code.
   *
   * Must be a finite, non-negative number; {@link verify} throws
   * {@link RangeError} otherwise.
   */
  readonly minDelayMs?: number;
}

function resolveMinDelay(minDelayMs: number | undefined): number {
  if (minDelayMs === undefined) {
    return 0;
  }

  if (!Number.isFinite(minDelayMs) || minDelayMs < 0) {
    throw new RangeError("minDelayMs must be a finite, non-negative number");
  }

  return minDelayMs;
}

function normalizeSecret(secret: Secret): Uint8Array {
  return typeof secret === "string" ? new TextEncoder().encode(secret) : secret;
}

function isSchema(schema: SchemaDef | Schema): schema is Schema {
  return typeof (schema as Schema).id === "string";
}

function resolveSchemaID(schema: SchemaDef | Schema): string {
  if (isSchema(schema)) {
    return schema.id;
  }

  validateSchemaDef(schema);
  return getSchemaID(schema);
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

/** Largest delay a numeric timer accepts; longer waits are split into chunks. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

async function waitForFloor(startedAt: number, minDelayMs: number): Promise<void> {
  const deadline = startedAt + minDelayMs;

  for (;;) {
    const remaining = deadline - performance.now();

    if (remaining <= 0) {
      return;
    }

    await sleep(Math.min(remaining, MAX_TIMER_DELAY_MS));
  }
}

/**
 * Mint a self-contained, authenticated code for schema data.
 *
 * The code carries a fresh MULSID and the tag binds it to `schema` and the
 * payload. Minting is synchronous; only {@link verify} can wait.
 *
 * Fields are packed in canonical name order and the schema contributes only its
 * ID to the tag, never the definition itself.
 *
 * A raw {@link SchemaDef} is validated at entry. A {@link Schema} from a store
 * is trusted, because registration already validated it.
 *
 * Throws {@link StoreError} for an invalid raw definition and
 * {@link InvalidCodeError} when the data cannot be represented.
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
 * Returns the embedded id and the decoded data only after the tag matches. The
 * tag is compared in constant time, so a wrong tag reveals nothing about how
 * many bytes matched.
 *
 * Dashes and whitespace are ignored, like in `decode`. Throws
 * {@link InvalidCodeError} for malformed input and {@link InvalidTagError} when
 * the code is well formed but its tag does not match the schema and secret.
 * When {@link VerifyOptions.minDelayMs} is set, the call always takes at least
 * that long. An invalid value throws {@link RangeError} before the timer
 * starts, so the floor does not apply to that throw. Passing `null` for
 * `options` uses the defaults.
 */
export async function verify<T extends SchemaDef>(
  schema: T,
  code: string,
  secret: Secret,
  options: VerifyOptions | null = {},
): Promise<DecodedCode<T>> {
  const minDelayMs = resolveMinDelay(options?.minDelayMs);
  const startedAt = performance.now();

  try {
    const schemaID = resolveSchemaID(schema);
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
  } finally {
    await waitForFloor(startedAt, minDelayMs);
  }
}
