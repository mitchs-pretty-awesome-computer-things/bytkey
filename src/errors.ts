/**
 * Shared store and code error types.
 *
 * Kept in a leaf module so the codec, the authentication layer, and the store
 * base classes can all raise them without importing each other.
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
