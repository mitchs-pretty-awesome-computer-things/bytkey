/**
 * Schema id generation.
 *
 * A schema's id is derived deterministically from its name and fields, so the
 * same schema always resolves to the same id. The name is part of the identity:
 * renaming a schema produces a new id. Changing the definition also produces a
 * new id, so schemas are immutable by design.
 *
 * Fields are sorted by name in code-unit order before hashing. Encoding and
 * decoding in BytKey core use the same canonical order and the field bit
 * widths defined here.
 */

import { createHash } from "node:crypto";
import type { DataField, SchemaDef } from "../schema.ts";

/** Maximum total payload width for a schema, in bits. */
export const MAX_SCHEMA_BITS = 256;

/** Maximum bit width for a single int field. */
export const MAX_INT_BITS = 32;

/**
 * Convert a field into a stable, serialization-friendly shape.
 */
function canonicalizeField(field: DataField): DataField {
  switch (field.kind) {
    case "bool":
      return { kind: "bool", name: field.name };
    case "int":
      return { kind: "int", name: field.name, bits: field.bits };
    case "enum":
      return { kind: "enum", name: field.name, values: field.values };
  }
}

function compareFieldName(a: DataField, b: DataField): number {
  if (a.name < b.name) {
    return -1;
  }
  if (a.name > b.name) {
    return 1;
  }
  return 0;
}

/**
 * Sort fields by name in code-unit order.
 *
 * This is the canonical field order for both schema ids and code payloads, so
 * the same definition in any order produces the same id and the same code
 * bits.
 */
export function canonicalizeFields(fields: ReadonlyArray<DataField>): ReadonlyArray<DataField> {
  return fields.toSorted(compareFieldName);
}

/**
 * Number of payload bits a field occupies in an encoded code.
 *
 * `int` fields use their declared width, `bool` fields use one bit, and `enum`
 * fields use the smallest width that can index every value.
 */
export function getFieldBits(field: DataField): number {
  switch (field.kind) {
    case "int":
      return field.bits;
    case "bool":
      return 1;
    case "enum":
      return Math.ceil(Math.log2(field.values.length));
    default:
      throw new TypeError(`Unknown field kind "${String((field as { kind?: unknown }).kind)}"`);
  }
}

/**
 * Build a canonical JSON representation of a schema definition.
 *
 * Fields are sorted by name in code-unit order before serialization. The same
 * set of fields in any definition order produces the same canonical form and
 * therefore the same schema id.
 */
function canonicalizeSchema(schema: SchemaDef): string {
  const fields = canonicalizeFields(schema.fields);
  return JSON.stringify({
    name: schema.name,
    fields: fields.map(canonicalizeField),
  });
}

/**
 * Compute the stable id for a schema definition.
 *
 * Uses SHA-256 over the canonical JSON representation and returns the first
 * 16 bytes as a hex string.
 */
export function getSchemaID(schema: SchemaDef): string {
  const canonical = canonicalizeSchema(schema);
  const hash = createHash("sha256").update(canonical).digest("hex");
  return hash.slice(0, 32);
}
