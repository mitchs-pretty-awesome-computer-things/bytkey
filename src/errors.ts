/**
 * Shared store and code error types.
 */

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
 * `SchemaStore.getByID` returns `null` for missing schemas; use this error on
 * core and admin paths that require a schema to proceed.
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
 * Kept separate from {@link InvalidTagError} so callers can treat malformed
 * input differently from a failed tag.
 */
export class InvalidCodeError extends StoreError {
  constructor(message: string, options?: ErrorOptions | undefined) {
    super(message, options);
    this.name = "InvalidCodeError";
  }
}

/**
 * Thrown when a well-formed code fails its tag check.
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
