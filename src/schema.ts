/**
 * Core schema types and the {@link SchemaStore} contract.
 *
 * Encoding/decoding logic lives in BytKey core, outside the store abstraction.
 * The store only owns registration and lookup of schema definitions.
 */

/**
 * Integer field with a fixed bit width.
 */
export interface IntField {
  readonly kind: "int";
  readonly bits: number;
}

/**
 * Boolean field — always a single bit, so no extra metadata is needed.
 */
export interface BoolField {
  readonly kind: "bool";
}

/**
 * Enum field with a closed set of string values.
 */
export interface EnumField {
  readonly kind: "enum";
  readonly values: ReadonlyArray<string>;
}

/**
 * A single field in a schema definition.
 */
export type DataField = {
  readonly name: string;
} & (IntField | BoolField | EnumField);

/**
 * User-provided schema definition.
 */
export interface SchemaDef {
  /**
   * Stable purpose key for the schema.
   *
   * The name is part of the schema identity: it is hashed into the schema ID,
   * so renaming a schema produces a different ID. It is not display metadata.
   * It must not be blank: an empty or whitespace-only name is rejected.
   */
  readonly name: string;

  /**
   * Fields that define the code payload shape.
   *
   * Registrations must satisfy these rules:
   *
   * - at least one field;
   * - field names are unique and match `[A-Za-z_][A-Za-z0-9_]*`;
   * - `int` fields have an integer bit width from 1 to 32;
   * - `bool` fields carry no extra metadata;
   * - `enum` fields list at least two unique, non-blank values; whitespace-only
   *   values are rejected;
   * - the total payload is at most 256 bits, where `int` contributes its bit
   *   width, `bool` contributes 1 bit, and `enum` contributes
   *   `ceil(log2(values.length))` bits.
   *
   * Field order in the definition is not semantically significant: fields are
   * canonicalized by name in code-unit order for ID generation and encoding.
   */
  readonly fields: ReadonlyArray<DataField>;
}

/**
 * A schema as stored by a {@link SchemaStore}: a validated definition plus its
 * stable, computed ID.
 */
export interface Schema extends SchemaDef {
  /** Stable identifier computed from the schema definition. */
  readonly id: string;
}

/**
 * Minimal contract for storing and retrieving {@link Schema} records.
 *
 * Implementations only need to support registration and lookup; listing is
 * available as an optional extension via {@link QueryableSchemaStore}.
 */
export interface SchemaStore {
  /**
   * Register a schema.
   *
   * The store computes the schema ID from the definition. Implementations must
   * validate the definition and throw `StoreError` when it violates the rules
   * documented on {@link SchemaDef}. Repeated registration of the same schema
   * is a no-op; the same definition always produces the same ID.
   */
  registerSchema(schemaDef: SchemaDef): Promise<void>;

  /** Look up a schema by its stable ID. Returns `null` if not found. */
  getByID(id: string): Promise<Schema | null>;
}

/**
 * Optional extension for backends that can enumerate registered schemas.
 *
 * Admin/debug tooling can use this without forcing minimal implementations to
 * support listing.
 */
export interface QueryableSchemaStore extends SchemaStore {
  /** Return all registered schemas in an implementation-defined order. */
  listSchemas(): Promise<ReadonlyArray<Schema>>;

  /** Return every registered schema with the given name. */
  findSchemasByName(name: string): Promise<ReadonlyArray<Schema>>;
}
