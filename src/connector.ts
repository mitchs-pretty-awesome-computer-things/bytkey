/**
 * Connector bundle and store base classes for the BytKey store abstraction.
 *
 * Shared error types live in `./errors.ts`.
 */

import { type Secret, verifyCode } from "./core.ts";
import type { RedeemOptions, Redemption, RedemptionData, RedemptionStore } from "./redemption.ts";
import type { Schema, SchemaDef, SchemaStore } from "./schema.ts";
import { getSchemaID, resolveSchemaID, validateSchemaDef } from "./util/schema.ts";
import { withMinDelay } from "./util/timing.ts";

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
 * {@link redeem} owns the verified half of the contract: it authenticates the
 * code with the core `verifyCode` helper and only then calls
 * {@link persistRedemption}, so a code that fails verification never reaches
 * storage. Subclasses only implement the actual persistence methods.
 *
 * Implementors must make {@link persistRedemption} atomic. Use the backend's
 * own uniqueness guarantee, such as a primary key or `UNIQUE` constraint on the
 * code id, so two concurrent redemptions cannot both insert. Do not rely on a
 * read-then-write check unless the backend serializes it, and do not treat the
 * `minDelayMs` option as a throttle: it is a timing-oracle defense, not a
 * concurrency control.
 */
export abstract class AbstractRedemptionStore<Extra = unknown> implements RedemptionStore<Extra> {
  async redeem<T extends SchemaDef>(
    schema: T,
    code: string,
    secret: Secret,
    extra?: Extra | undefined,
    opts?: RedeemOptions | null,
  ): Promise<Redemption<T, Extra>> {
    return withMinDelay(opts?.minDelayMs, async () => {
      const schemaID = resolveSchemaID(schema);
      const verified = verifyCode(schema, code, secret, schemaID);

      return this.persistRedemption(verified.id, schemaID, verified.data, extra);
    });
  }

  /**
   * Persist a verified code and return its stored record.
   *
   * Called only after the code has passed its tag check, so implementations
   * must not verify again: they own uniqueness, not authenticity.
   */
  protected abstract persistRedemption<T extends SchemaDef>(
    id: string,
    schemaID: string,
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
   *
   * Implementers can return the result straight from {@link persistRedemption}:
   * a record typed by a concrete schema is assignable to the untyped
   * {@link Redemption} shape that lookups use, so no assertion is needed.
   */
  protected makeRedemption<T extends SchemaDef>(
    id: string,
    schemaID: string,
    data: RedemptionData<T>,
    extra?: Extra | undefined,
  ): Redemption<T, Extra> {
    return {
      id,
      schemaID,
      redeemedAt: new Date(),
      data,
      ...(extra === undefined ? {} : { extra }),
    };
  }
}
