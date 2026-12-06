/**
 * In-memory reference connector for BytKey.
 *
 * A process-local implementation intended for testing, development, and as a
 * reference for backend connector authors.
 */

import {
  AbstractBytKeyConnector,
  AbstractRedemptionStore,
  AbstractSchemaStore,
} from "../../connector.ts";
import { AlreadyRedeemedError } from "../../errors.ts";
import {
  type ListRedemptionsOptions,
  type QueryableRedemptionStore,
  type Redemption,
  type RedemptionData,
  resolveListRedemptionsOptions,
} from "../../redemption.ts";
import type { QueryableSchemaStore, Schema, SchemaDef } from "../../schema.ts";
import { getSchemaID, validateSchemaDef } from "../../util/schema.ts";

/**
 * In-memory implementation of `SchemaStore`.
 *
 * Also implements {@link QueryableSchemaStore} so admin/debug tooling can
 * enumerate registered schemas without extra infrastructure.
 */
export class InMemorySchemaStore extends AbstractSchemaStore implements QueryableSchemaStore {
  readonly #schemas = new Map<string, Schema>();

  /**
   * @param schemas - Definitions to register at construction.
   */
  constructor(schemas?: ReadonlyArray<SchemaDef>) {
    super();

    for (const schemaDef of schemas ?? []) {
      validateSchemaDef(schemaDef);

      const id = getSchemaID(schemaDef);
      this.#schemas.set(id, { ...schemaDef, id });
    }
  }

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
 * Atomic only within this process. Reads return copies, including the record,
 * timestamp, data, and `extra` when it can be cloned.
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
 * Falls back to the original reference when the payload cannot be cloned, such
 * as one holding functions.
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
export class InMemoryConnector<Extra = unknown> extends AbstractBytKeyConnector<Extra> {
  /** In-memory schema store. */
  readonly schemaStore: InMemorySchemaStore;

  /** In-memory redemption store. */
  readonly redemptionStore: InMemoryRedemptionStore<Extra>;

  /**
   * @param options - Optional initialization options.
   * @param options.schemas - Schemas to register during construction.
   */
  constructor(options?: { readonly schemas?: ReadonlyArray<SchemaDef> }) {
    super();

    this.schemaStore = new InMemorySchemaStore(options?.schemas);
    this.redemptionStore = new InMemoryRedemptionStore<Extra>();
  }
}
