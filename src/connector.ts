/**
 * Connector bundle and store base classes.
 */

import { type Secret, verifyCode } from "./core.ts";
import type { RedeemOptions, Redemption, RedemptionData, RedemptionStore } from "./redemption.ts";
import type { Schema, SchemaDef, SchemaStore } from "./schema.ts";
import { getSchemaID, resolveSchemaID, validateSchemaDef } from "./util/schema.ts";
import { withMinDelay } from "./util/timing.ts";

/**
 * A connector bundles the schema and redemption stores used by BytKey core,
 * plus a `redeem` proxy over the redemption store.
 */
export interface BytKeyConnector<Extra = unknown> {
  /** Store for schema registration and lookup. */
  readonly schemaStore: SchemaStore;

  /** Store for atomic code redemption and redemption lookup. */
  readonly redemptionStore: RedemptionStore<Extra>;

  /**
   * Verify a code and atomically redeem it, with the same contract as
   * {@link RedemptionStore["redeem"]}.
   */
  redeem<T extends SchemaDef>(
    schema: T,
    code: string,
    secret: Secret,
    extra?: Extra | undefined,
    opts?: RedeemOptions | null,
  ): Promise<Redemption<T, Extra>>;
}

/**
 * Optional base class for {@link BytKeyConnector} implementations.
 *
 * Supplies the `redeem` proxy, so a connector only implements its stores.
 */
export abstract class AbstractBytKeyConnector<Extra = unknown> implements BytKeyConnector<Extra> {
  abstract readonly schemaStore: SchemaStore;

  abstract readonly redemptionStore: RedemptionStore<Extra>;

  constructor() {
    // Destructured `const { redeem } = connector` relies on this binding.
    this.redeem = this.redeem.bind(this);
  }

  /**
   * Redeem through {@link redemptionStore}; see
   * {@link BytKeyConnector["redeem"]} for the full contract.
   */
  async redeem<T extends SchemaDef>(
    schema: T,
    code: string,
    secret: Secret,
    extra?: Extra | undefined,
    opts?: RedeemOptions | null,
  ): Promise<Redemption<T, Extra>> {
    return this.redemptionStore.redeem(schema, code, secret, extra, opts);
  }
}

/**
 * Optional base class for {@link SchemaStore} implementations.
 *
 * Validates definitions at registration and treats registering the same schema
 * twice as a no-op. Subclasses implement persistence and lookup.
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
 * {@link RedemptionStore["redeem"]} authenticates the code with the core
 * `verifyCode` helper and only then calls {@link persistRedemption}, so a code
 * that fails verification never reaches storage. Implementors must make
 * {@link persistRedemption} atomic, using the backend's own uniqueness
 * guarantee on the code id.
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
   * owns the floor for the whole call.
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
   * Returns `null` when the id is missing or the stored record belongs to a
   * different schema. Pass a `Schema` obtained from a store.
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
