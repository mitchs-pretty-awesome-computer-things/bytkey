/**
 * Schema ids and definition validation.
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
import { StoreError } from "../errors.ts";
import type { DataField, Schema, SchemaDef } from "../schema.ts";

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

/**
 * Resolve the id of a definition or a stored schema.
 *
 * A raw {@link SchemaDef} is validated first and then hashed. A {@link Schema}
 * that carries an `id` string is trusted as-is, because only a schema returned
 * by a {@link SchemaStore} is guaranteed to have been validated. A hand-built
 * one with a forged id therefore bypasses validation by design, the same trust
 * model as `mint` and `verify`, so callers must pass store-returned schemas.
 *
 * Throws {@link StoreError} when a raw definition violates the rules documented
 * on {@link SchemaDef}.
 */
export function resolveSchemaID(schema: SchemaDef | Schema): string {
  if (typeof (schema as Schema).id === "string") {
    return (schema as Schema).id;
  }

  validateSchemaDef(schema);
  return getSchemaID(schema);
}

const FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function validateField(field: DataField, schemaName: string, fieldNames: Set<string>): void {
  const label = `Schema "${schemaName}" field "${field.name}"`;

  if (!FIELD_NAME_PATTERN.test(field.name)) {
    throw new StoreError(`${label}: field name must match ${FIELD_NAME_PATTERN.source}`);
  }

  if (fieldNames.has(field.name)) {
    throw new StoreError(`${label}: duplicate field name`);
  }
  fieldNames.add(field.name);

  switch (field.kind) {
    case "int":
      if (!Number.isInteger(field.bits) || field.bits < 1 || field.bits > MAX_INT_BITS) {
        throw new StoreError(`${label}: int bits must be an integer from 1 to ${MAX_INT_BITS}`);
      }
      break;
    case "bool": {
      const extras = Object.keys(field).filter((key) => key !== "kind" && key !== "name");
      if (extras.length > 0) {
        throw new StoreError(`${label}: bool fields carry no extra metadata`);
      }
      break;
    }
    case "enum": {
      if (field.values.length < 2) {
        throw new StoreError(`${label}: enum requires at least two values`);
      }

      const seenValues = new Set<string>();
      for (const value of field.values) {
        if (typeof value !== "string" || value.trim().length === 0) {
          throw new StoreError(`${label}: enum values must be non-blank strings`);
        }
        if (seenValues.has(value)) {
          throw new StoreError(`${label}: enum values must be unique`);
        }
        seenValues.add(value);
      }
      break;
    }
    default:
      throw new StoreError(
        `${label}: unknown field kind "${String((field as { kind?: unknown }).kind)}"`,
      );
  }
}

/**
 * Validate a user-provided schema definition against the registration rules.
 *
 * Shared with `./core.ts`, which validates raw definitions at entry. A
 * {@link Schema} that came from a store has already been validated.
 *
 * Throws {@link StoreError} when the definition violates the rules documented
 * on {@link SchemaDef}.
 */
export function validateSchemaDef(schemaDef: SchemaDef): void {
  if (schemaDef.name.trim().length === 0) {
    throw new StoreError("Schema name must not be blank");
  }

  if (schemaDef.fields.length === 0) {
    throw new StoreError(`Schema "${schemaDef.name}" must define at least one field`);
  }

  const fieldNames = new Set<string>();
  let totalBits = 0;
  for (const field of schemaDef.fields) {
    validateField(field, schemaDef.name, fieldNames);
    totalBits += getFieldBits(field);
  }

  if (totalBits > MAX_SCHEMA_BITS) {
    throw new StoreError(
      `Schema "${schemaDef.name}" uses ${totalBits} payload bits; the maximum is ${MAX_SCHEMA_BITS}`,
    );
  }
}
