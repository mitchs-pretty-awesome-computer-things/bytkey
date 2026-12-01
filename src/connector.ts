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
 * This is the supported way to implement {@link RedemptionStore}:
 * {@link RedemptionStore["redeem"]} authenticates the code with the core
 * `verifyCode` helper and only then calls {@link persistRedemption}, so a code
 * that fails verification never reaches storage. Implementing the interface
 * directly would mean reproducing that verify-first ordering, the single
 * `minDelayMs` floor over the whole call, and the atomic insert described
 * below.
 *
 * Implementors must make {@link persistRedemption} atomic. Use the backend's
 * own uniqueness guarantee, such as a primary key or `UNIQUE` constraint on the
 * code id, so two concurrent redemptions cannot both insert. A
 * `SELECT`-then-`INSERT` is not atomic across processes: only the in-memory
 * reference implementation gets away with a read-then-write check, because it
 * runs without an intervening `await`. Do not treat the `minDelayMs` option as
 * a throttle: it is a timing-oracle defense, not a concurrency control.
 */
export abstract class AbstractRedemptionStore<Extra = unknown> implements RedemptionStore<Extra> {
  /**
   * The {@link RedemptionStore["redeem"]} method, with one floor covering
   * verification, persistence, and every failure. See the interface for the
   * full contract.
   *
   * `opts` is the fifth argument: pass `undefined` for `extra` to set it alone.
   */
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
   * must not verify again: they own uniqueness, not authenticity. They must not
   * apply their own `minDelayMs` floor either: {@link RedemptionStore["redeem"]}
   * owns the single floor for the whole call.
   */
  protected abstract persistRedemption<T extends SchemaDef>(
    id: string,
    schemaID: string,
    data: RedemptionData<T>,
    extra?: Extra | undefined,
  ): Promise<Redemption<T, Extra>>;

  abstract isRedeemed(id: string): Promise<boolean>;

  /**
   * Typed read: look up a redemption and confirm it belongs to `schema`.
   *
   * Shared with every implementation, which only supplies the untyped
   * `getRedemptionByID` lookup. The assertion below is sound under the store
   * contract: the stored `schemaID` matched and `schema` is expected to be a
   * store-returned {@link Schema}, so only a forged id outside that contract
   * could make the stored data shape differ.
   */
  async getRedemption<T extends Schema>(
    id: string,
    schema: T,
  ): Promise<Redemption<T, Extra> | null> {
    const redemption = await this.getRedemptionByID(id);
    if (redemption === null || redemption.schemaID !== schema.id) {
      return null;
    }

    return redemption as Redemption<T, Extra>;
  }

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
