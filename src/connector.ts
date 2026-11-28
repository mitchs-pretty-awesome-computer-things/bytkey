/**
 * Connector bundle and shared error types for the BytKey store abstraction.
 */

import type { Redemption, RedemptionData, RedemptionStore } from "./redemption";
import type { DataField, Schema, SchemaDef, SchemaStore } from "./schema";
import { getSchemaID } from "./util/schema";

/**
 * A connector bundles the schema and redemption stores used by BytKey core.
 *
 * Connectors are responsible for providing a consistent pair of stores. They
 * accept an external connection (pool/client) where needed and do not expose a
 * connect/close lifecycle in the core contract.
 */
export interface BytKeyConnector {
  /** Store for schema registration and lookup. */
  readonly schemaStore: SchemaStore;

  /** Store for atomic code redemption and redemption lookup. */
  readonly redemptionStore: RedemptionStore;
}

/**
 * Base error class for all store-related failures.
 */
export class StoreError extends Error {
  constructor(message: string, options?: ErrorOptions | undefined) {
    super(message, options);
    this.name = "StoreError";
  }
}

/**
 * Thrown when a required schema cannot be found.
 *
 * The store lookup methods return `null` for missing schemas; this error is
 * intended for higher-level code that expects a schema to exist.
 */
export class SchemaNotFoundError extends StoreError {
  constructor(
    message: string,
    public readonly lookup: { readonly name: string } | { readonly id: string },
    options?: ErrorOptions | undefined,
  ) {
    super(message, options);
    this.name = "SchemaNotFoundError";
  }
}

/**
 * Thrown when attempting to redeem a code that has already been redeemed.
 */
export class AlreadyRedeemedError extends StoreError {
  constructor(
    message: string,
    public readonly id: string,
    options?: ErrorOptions | undefined,
  ) {
    super(message, options);
    this.name = "AlreadyRedeemedError";
  }
}

const FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_SCHEMA_BITS = 256;
const MAX_INT_BITS = 32;

function getFieldBits(field: DataField): number {
  switch (field.kind) {
    case "int":
      return field.bits;
    case "bool":
      return 1;
    case "enum":
      return Math.ceil(Math.log2(field.values.length));
    default:
      throw new StoreError(`Unknown field kind "${String((field as { kind?: unknown }).kind)}"`);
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

function validateSchemaDef(schemaDef: SchemaDef): void {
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

/**
 * Optional base class for {@link SchemaStore} implementations.
 *
 * Handles the validation and idempotency rules from the store contract:
 * registering an invalid definition throws, and registering the same schema
 * twice is a no-op. Schema identity is determined by the name and canonical
 * field set, both of which feed the computed ID.
 *
 * Subclasses only need to implement the actual persistence methods.
 */
export abstract class AbstractSchemaStore implements SchemaStore {
  async registerSchema(schemaDef: SchemaDef): Promise<void> {
    validateSchemaDef(schemaDef);

    const id = getSchemaID(schemaDef);
    const existingByID = await this.getByID(id);
    if (existingByID !== null) {
      return;
    }

    await this.persistSchema({ ...schemaDef, id });
  }

  protected abstract persistSchema(schema: Schema): Promise<void>;

  abstract getByID(id: string): Promise<Schema | null>;
}

/**
 * Optional base class for {@link RedemptionStore} implementations.
 *
 * Provides a helper for constructing {@link Redemption} records with a
 * store-generated timestamp. Subclasses must implement the persistence and
 * atomicity semantics required by the store contract.
 */
export abstract class AbstractRedemptionStore<Extra = unknown> implements RedemptionStore<Extra> {
  abstract redeem<T extends Schema>(
    id: string,
    schema: T,
    data: RedemptionData<T>,
    extra?: Extra | undefined,
  ): Promise<Redemption<T, Extra>>;

  abstract isRedeemed(id: string): Promise<boolean>;

  abstract getRedemption<T extends Schema>(
    id: string,
    schema: T,
  ): Promise<Redemption<T, Extra> | null>;

  /**
   * Build a {@link Redemption} record with a store-generated timestamp.
   */
  protected makeRedemption<T extends Schema>(
    id: string,
    schema: T,
    data: RedemptionData<T>,
    extra?: Extra | undefined,
  ): Redemption<T, Extra> {
    return {
      id,
      schemaID: schema.id,
      redeemedAt: new Date(),
      data,
      extra,
    };
  }
}
