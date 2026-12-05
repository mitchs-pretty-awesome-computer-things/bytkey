/**
 * Schema IDs and definition validation.
 *
 * A schema ID is derived deterministically from its name and fields, so the
 * same definition always resolves to the same ID. Changing the definition
 * produces a new ID; schemas are immutable.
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
 * Fields are sorted by name in code-unit order before serialization.
 */
function canonicalizeSchema(schema: SchemaDef): string {
  const fields = canonicalizeFields(schema.fields);
  return JSON.stringify({
    name: schema.name,
    fields: fields.map(canonicalizeField),
  });
}

/**
 * Compute the stable ID for a schema definition.
 *
 * Returns a 32-character lowercase hex string.
 */
export function getSchemaID(schema: SchemaDef): string {
  const canonical = canonicalizeSchema(schema);
  const hash = createHash("sha256").update(canonical).digest("hex");
  return hash.slice(0, 32);
}

/**
 * Resolve the ID of a definition or a stored schema.
 *
 * A raw {@link SchemaDef} is validated and hashed. A {@link Schema} that
 * carries an `id` string is trusted as-is, so callers must pass store-returned
 * schemas.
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

const INT_FIELD_KEYS: ReadonlyArray<string> = ["kind", "name", "bits"];
const BOOL_FIELD_KEYS: ReadonlyArray<string> = ["kind", "name"];
const ENUM_FIELD_KEYS: ReadonlyArray<string> = ["kind", "name", "values"];

function rejectExtraMetadata(
  field: DataField,
  allowedKeys: ReadonlyArray<string>,
  label: string,
): void {
  const extras = Object.keys(field).filter((key) => !allowedKeys.includes(key));

  if (extras.length > 0) {
    throw new StoreError(`${label}: ${field.kind} fields carry no extra metadata`);
  }
}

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
      rejectExtraMetadata(field, INT_FIELD_KEYS, label);

      if (!Number.isInteger(field.bits) || field.bits < 1 || field.bits > MAX_INT_BITS) {
        throw new StoreError(`${label}: int bits must be an integer from 1 to ${MAX_INT_BITS}`);
      }
      break;
    case "bool":
      rejectExtraMetadata(field, BOOL_FIELD_KEYS, label);
      break;
    case "enum": {
      rejectExtraMetadata(field, ENUM_FIELD_KEYS, label);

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
