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
import type {
  ListRedemptionsOptions,
  QueryableRedemptionStore,
  Redemption,
  RedemptionData,
} from "../redemption.ts";
import type { QueryableSchemaStore, Schema, SchemaDef } from "../schema.ts";
import { resolveListRedemptionsOptions } from "../util/listing.ts";

/**
 * In-memory implementation of `SchemaStore`.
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
 * In-memory implementation of `RedemptionStore`.
 *
 * Atomicity holds for this process only: JavaScript is single-threaded, and
 * {@link persistRedemption} checks for an existing record and inserts it with
 * no `await` between the check and the insert. That gap-free read-then-write is
 * what makes it safe here; a multi-process or distributed deployment needs a
 * backend whose insert is atomic, such as a primary key or `UNIQUE` constraint
 * on the code id, never a `SELECT`-then-`INSERT`.
 *
 * Reads return copies: the record, its timestamp, its decoded data, and its
 * `extra` payload are cloned when the payload supports cloning, so callers
 * cannot corrupt stored records. The same holds for the record returned by a
 * successful redemption.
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
    extra?: Extra | undefined,
  ): Promise<Redemption<T, Extra>> {
    if (this.#redemptions.has(id)) {
      throw new AlreadyRedeemedError(`Code ${id} has already been redeemed`, id);
    }

    const redemption = this.makeRedemption(id, schemaID, data, extra);
    this.#redemptions.set(id, copyRedemption(redemption));
    return copyRedemption(redemption);
  }

  async isRedeemed(id: string): Promise<boolean> {
    return this.#redemptions.has(id);
  }

  async getRedemptionByID(id: string): Promise<Redemption<Schema, Extra> | null> {
    const redemption = this.#redemptions.get(id);
    return redemption === undefined ? null : copyRedemption(redemption);
  }

  async listRedemptions(
    options?: ListRedemptionsOptions,
  ): Promise<ReadonlyArray<Redemption<Schema, Extra>>> {
    const { limit, offset, order } = resolveListRedemptionsOptions(options);
    const direction = order === "desc" ? -1 : 1;
    const ordered = Array.from(this.#redemptions.values()).toSorted(
      (a, b) => compareRedemptions(a, b) * direction,
    );
    const page =
      limit === undefined ? ordered.slice(offset) : ordered.slice(offset, offset + limit);

    return page.map((redemption) => copyRedemption(redemption));
  }
}

/**
 * Compare two records by `redeemedAt`, then by code id.
 *
 * Code ids are unique, so the order is total: reversing the comparator gives
 * the exact reverse sequence rather than an unstable reordering of ties.
 */
function compareRedemptions(a: Redemption<Schema>, b: Redemption<Schema>): number {
  const delta = a.redeemedAt.getTime() - b.redeemedAt.getTime();

  if (delta !== 0) {
    return delta;
  }

  if (a.id < b.id) {
    return -1;
  }

  return a.id > b.id ? 1 : 0;
}

/**
 * Copy a stored record for a read.
 *
 * Redemption data values are primitives, so copying the record, its timestamp,
 * and its data is a full copy. `extra` is opaque, so it goes through
 * {@link copyExtra}.
 */
function copyRedemption<T extends SchemaDef, Extra>(
  redemption: Redemption<T, Extra>,
): Redemption<T, Extra> {
  return {
    ...redemption,
    redeemedAt: new Date(redemption.redeemedAt.getTime()),
    data: { ...redemption.data },
    ...(redemption.extra === undefined ? {} : { extra: copyExtra(redemption.extra) }),
  };
}

/**
 * Clone backend-defined metadata.
 *
 * `extra` is opaque, so use the platform clone and fall back to the original
 * reference when the payload cannot be cloned, such as one holding functions.
 * Such payloads stay shared, so treat them as immutable.
 */
function copyExtra<Extra>(extra: Extra): Extra {
  try {
    return structuredClone(extra);
  } catch {
    return extra;
  }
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
