/**
 * In-memory reference connector for BytKey.
 *
 * This is a single-threaded, process-local implementation intended for
 * testing, development, and as a reference for backend connector authors.
 */

import {
  AbstractRedemptionStore,
  AbstractSchemaStore,
  type BytKeyConnector,
} from "../connector.ts";
import { AlreadyRedeemedError } from "../errors.ts";
import type { QueryableRedemptionStore, Redemption, RedemptionData } from "../redemption.ts";
import type { QueryableSchemaStore, Schema, SchemaDef } from "../schema.ts";

/**
 * In-memory implementation of {@link SchemaStore}.
 *
 * Also implements {@link QueryableSchemaStore} so admin/debug tooling can
 * enumerate registered schemas without extra infrastructure.
 */
export class InMemorySchemaStore extends AbstractSchemaStore implements QueryableSchemaStore {
  readonly #schemas = new Map<string, Schema>();

  protected async persistSchema(schema: Schema): Promise<void> {
    this.#schemas.set(schema.id, schema);
  }

  async getByID(id: string): Promise<Schema | null> {
    return this.#schemas.get(id) ?? null;
  }

  async listSchemas(): Promise<ReadonlyArray<Schema>> {
    return Array.from(this.#schemas.values());
  }

  async findSchemasByName(name: string): Promise<ReadonlyArray<Schema>> {
    return Array.from(this.#schemas.values()).filter((schema) => schema.name === name);
  }
}

/**
 * In-memory implementation of {@link RedemptionStore}.
 *
 * Atomicity holds for this process only: JavaScript is single-threaded, and
 * {@link persistRedemption} checks for an existing record and inserts it with
 * no `await` between the check and the insert. That gap-free read-then-write is
 * what makes it safe here; a multi-process or distributed deployment needs a
 * backend whose insert is atomic, such as a primary key or `UNIQUE` constraint
 * on the code id, never a `SELECT`-then-`INSERT`.
 *
 * Reads return copies: the record, its timestamp, and its decoded data are
 * cloned, so callers cannot mutate stored records. The `extra` payload is
 * returned by reference, so treat it as immutable.
 *
 * Also implements {@link QueryableRedemptionStore} for enumeration.
 */
export class InMemoryRedemptionStore<Extra = unknown>
  extends AbstractRedemptionStore<Extra>
  implements QueryableRedemptionStore<Extra>
{
  readonly #redemptions = new Map<string, Redemption<Schema, Extra>>();

  protected async persistRedemption<T extends SchemaDef>(
    id: string,
    schemaID: string,
    data: RedemptionData<T>,
    extra?: Extra,
  ): Promise<Redemption<T, Extra>> {
    if (this.#redemptions.has(id)) {
      throw new AlreadyRedeemedError(`Code ${id} has already been redeemed`, id);
    }

    const redemption = this.makeRedemption(id, schemaID, data, extra);
    this.#redemptions.set(id, copyRedemption(redemption));
    return redemption;
  }

  async isRedeemed(id: string): Promise<boolean> {
    return this.#redemptions.has(id);
  }

  async getRedemption<T extends Schema>(
    id: string,
    schema: T,
  ): Promise<Redemption<T, Extra> | null> {
    const redemption = await this.getRedemptionByID(id);
    if (redemption === null || redemption.schemaID !== schema.id) {
      return null;
    }
    // Sound only because the schema ID matched and `schema` is expected to be a
    // store-returned Schema; a hand-built one with a forged id is out of contract.
    return redemption as Redemption<T, Extra>;
  }

  async getRedemptionByID(id: string): Promise<Redemption<Schema, Extra> | null> {
    const redemption = this.#redemptions.get(id);
    return redemption === undefined ? null : copyRedemption(redemption);
  }

  async listRedemptions(): Promise<ReadonlyArray<Redemption<Schema, Extra>>> {
    return Array.from(this.#redemptions.values(), (redemption) => copyRedemption(redemption));
  }
}

/**
 * Copy a stored record for a read.
 *
 * Redemption data values are primitives, so copying the record, its timestamp,
 * and its data is a full copy. `extra` is backend-defined and returned by
 * reference.
 */
function copyRedemption<T extends SchemaDef, Extra>(
  redemption: Redemption<T, Extra>,
): Redemption<T, Extra> {
  return {
    ...redemption,
    redeemedAt: new Date(redemption.redeemedAt.getTime()),
    data: { ...redemption.data },
  };
}

/**
 * Connector bundle backed by in-memory stores.
 */
export interface InMemoryConnector<Extra = unknown> extends BytKeyConnector {
  /** In-memory schema store. */
  readonly schemaStore: InMemorySchemaStore;

  /** In-memory redemption store. */
  readonly redemptionStore: InMemoryRedemptionStore<Extra>;
}

/**
 * Factory for the in-memory reference connector.
 *
 * @param options - Optional initialization options.
 * @param options.schemas - Schemas to register before the connector is returned.
 * Useful for tests and for deployments with a static, known schema catalog.
 */
export async function inMemoryConnector<Extra = unknown>(options?: {
  readonly schemas?: ReadonlyArray<SchemaDef>;
}): Promise<InMemoryConnector<Extra>> {
  const schemaStore = new InMemorySchemaStore();
  await Promise.all((options?.schemas ?? []).map((schema) => schemaStore.registerSchema(schema)));

  return {
    schemaStore,
    redemptionStore: new InMemoryRedemptionStore<Extra>(),
  };
}
