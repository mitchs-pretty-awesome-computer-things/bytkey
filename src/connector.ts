/**
 * Connector bundle and shared error types for the BytKey store abstraction.
 */

import type { Redemption, RedemptionData, RedemptionStore } from "./redemption.ts";
import type { DataField, Schema, SchemaDef, SchemaStore } from "./schema.ts";
import { getFieldBits, getSchemaID, MAX_INT_BITS, MAX_SCHEMA_BITS } from "./util/schema.ts";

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
 * `SchemaStore.getByID` returns `null` for missing schemas. This error is for
 * core and admin paths that require a schema to proceed, such as decoding a
 * code whose schema ID is not registered. Support flows that only inspect a
 * stored record should call `getByID` and handle `null` themselves.
 */
export class SchemaNotFoundError extends StoreError {
  constructor(
    message: string,
    /** The schema ID that was not found. */
    public readonly lookup: { readonly id: string },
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

/**
 * Thrown when a code fails structural validation before any authentication
 * check.
 *
 * Raised by codec implementations for malformed input. The store contract does
 * not define the code format, so the exact failures are codec-specific. Kept
 * separate from {@link InvalidTagError} so callers can treat malformed input
 * (likely a typo) differently from a failed MAC (likely forgery).
 */
export class InvalidCodeError extends StoreError {
  constructor(message: string, options?: ErrorOptions | undefined) {
    super(message, options);
    this.name = "InvalidCodeError";
  }
}

/**
 * Thrown when a well-formed code fails its MAC check.
 *
 * Kept separate from {@link InvalidCodeError} so callers can track forged or
 * tampered codes independently from malformed input.
 */
export class InvalidTagError extends StoreError {
  constructor(message: string, options?: ErrorOptions | undefined) {
    super(message, options);
    this.name = "InvalidTagError";
  }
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

  abstract getRedemptionByID(id: string): Promise<Redemption<Schema, Extra> | null>;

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
      ...(extra === undefined ? {} : { extra }),
    };
  }
}
