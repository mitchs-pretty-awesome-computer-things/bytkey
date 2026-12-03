/**
 * SQLite connector for BytKey, backed by the built-in `node:sqlite` module.
 *
 * The driver is synchronous, so the stores wrap it in the async store contract.
 * Migrations are explicit: the connector never runs DDL, so call `migrate` (or
 * apply {@link sqliteSchemaSQL} with your own runner) before connecting. For an
 * in-memory database, open it yourself, migrate it, then pass it as `db`.
 */

import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  AbstractRedemptionStore,
  AbstractSchemaStore,
  type BytKeyConnector,
} from "../connector.ts";
import { AlreadyRedeemedError, StoreError } from "../errors.ts";
import type {
  ListRedemptionsOptions,
  QueryableRedemptionStore,
  Redemption,
  RedemptionData,
} from "../redemption.ts";
import type { QueryableSchemaStore, Schema, SchemaDef } from "../schema.ts";
import { resolveListRedemptionsOptions } from "../util/listing.ts";

const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const SQLITE_CONSTRAINT_UNIQUE = 2067;

/**
 * The SQL for the current schema version.
 *
 * Shipped as `migrations/0001_init.sql` for custom migration runners.
 */
export const sqliteSchemaSQL: string = readFileSync(
  new URL("./sqlite/migrations/0001_init.sql", import.meta.url),
  "utf8",
);

/**
 * Apply the shipped SQLite migration.
 *
 * Idempotent: run it on every startup without guarding on a migration version.
 * The connector does not call this itself, so apply it before connecting.
 */
export function migrate(db: DatabaseSync): void {
  db.exec(sqliteSchemaSQL);
}

/**
 * Validate a stored schema row.
 */
function rowToSchema(row: Record<string, SQLOutputValue>): Schema {
  const definition = JSON.parse(String(row.definition)) as SchemaDef;

  return { ...definition, id: String(row.id) };
}

/**
 * Rebuild a redemption record from its row.
 *
 * A `null` `extra` column means no extra was supplied, while a JSON `null`
 * means `null` was stored as the value.
 */
function rowToRedemption<Extra>(row: Record<string, SQLOutputValue>): Redemption<Schema, Extra> {
  const extra = row.extra;

  return {
    id: String(row.id),
    schemaID: String(row.schemaID),
    redeemedAt: new Date(Number(row.redeemedAt)),
    data: JSON.parse(String(row.data)) as RedemptionData<Schema>,
    ...(extra === null ? {} : { extra: JSON.parse(String(extra)) as Extra }),
  };
}

/**
 * Serialize an extra payload, keeping "absent" distinct from a stored `null`.
 */
function serializeExtra<Extra>(extra: Extra | undefined): string | null {
  if (extra === undefined) {
    return null;
  }

  const serialized = JSON.stringify(extra);

  if (serialized === undefined) {
    throw new StoreError("SQLite redemption extra must be JSON-serializable");
  }

  return serialized;
}

/**
 * Detect the primary-key and unique-constraint failures the insert can raise.
 */
function isUniqueConstraintError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const { errcode, message } = error as { errcode?: unknown; message?: unknown };

  return (
    errcode === SQLITE_CONSTRAINT_PRIMARYKEY ||
    errcode === SQLITE_CONSTRAINT_UNIQUE ||
    (typeof message === "string" && message.includes("UNIQUE constraint failed"))
  );
}

/**
 * Fail fast when the database has not been migrated.
 */
function assertMigrated(db: DatabaseSync): void {
  const row = db
    .prepare(
      "SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('schemas', 'redemptions')",
    )
    .get();

  if (Number(row?.count) !== 2) {
    throw new StoreError(
      "SQLite database is missing the BytKey tables. Call migrate(db) from @mpact/bytkey/sqlite, or apply sqliteSchemaSQL with your own migration runner, before creating the connector. For an in-memory database, open it with new DatabaseSync(':memory:'), call migrate(db), then pass it as { db }.",
    );
  }
}

/**
 * SQLite implementation of `SchemaStore`.
 *
 * Also implements {@link QueryableSchemaStore} for enumeration.
 */
export class SqliteSchemaStore extends AbstractSchemaStore implements QueryableSchemaStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    super();
    this.#db = db;
  }

  protected async persistSchema(schema: Schema): Promise<void> {
    try {
      this.#db
        .prepare("INSERT INTO schemas (id, name, definition) VALUES (?, ?, ?)")
        .run(schema.id, schema.name, JSON.stringify({ name: schema.name, fields: schema.fields }));
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        throw error;
      }
    }
  }

  async getByID(id: string): Promise<Schema | null> {
    const row = this.#db.prepare("SELECT id, definition FROM schemas WHERE id = ?").get(id);

    return row === undefined ? null : rowToSchema(row);
  }

  async listSchemas(): Promise<ReadonlyArray<Schema>> {
    const rows = this.#db.prepare("SELECT id, definition FROM schemas").all();

    return rows.map(rowToSchema);
  }

  async findSchemasByName(name: string): Promise<ReadonlyArray<Schema>> {
    const rows = this.#db.prepare("SELECT id, definition FROM schemas WHERE name = ?").all(name);

    return rows.map(rowToSchema);
  }
}

/**
 * SQLite implementation of `RedemptionStore`.
 *
 * Atomicity comes from the primary key on the redemption id: a second insert
 * for the same id fails at the database, so concurrent redemptions cannot both
 * succeed. The failure is mapped to {@link AlreadyRedeemedError}.
 *
 * Reads build fresh records from the row, so callers cannot corrupt stored data.
 *
 * Also implements {@link QueryableRedemptionStore} for enumeration.
 */
export class SqliteRedemptionStore<Extra = unknown>
  extends AbstractRedemptionStore<Extra>
  implements QueryableRedemptionStore<Extra>
{
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    super();
    this.#db = db;
  }

  protected async persistRedemption<T extends SchemaDef>(
    id: string,
    schemaID: string,
    data: RedemptionData<T>,
    extra?: Extra | undefined,
  ): Promise<Redemption<T, Extra>> {
    const redemption = this.makeRedemption(id, schemaID, data, extra);

    try {
      this.#db
        .prepare(
          "INSERT INTO redemptions (id, schemaID, data, extra, redeemedAt) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          id,
          schemaID,
          JSON.stringify(data),
          serializeExtra(extra),
          redemption.redeemedAt.getTime(),
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new AlreadyRedeemedError(`Code ${id} has already been redeemed`, id, {
          cause: error,
        });
      }

      throw error;
    }

    return redemption;
  }

  async isRedeemed(id: string): Promise<boolean> {
    return this.#db.prepare("SELECT 1 FROM redemptions WHERE id = ?").get(id) !== undefined;
  }

  async getRedemptionByID(id: string): Promise<Redemption<Schema, Extra> | null> {
    const row = this.#db
      .prepare("SELECT id, schemaID, data, extra, redeemedAt FROM redemptions WHERE id = ?")
      .get(id);

    return row === undefined ? null : rowToRedemption<Extra>(row);
  }

  async listRedemptions(
    options?: ListRedemptionsOptions,
  ): Promise<ReadonlyArray<Redemption<Schema, Extra>>> {
    const { limit, offset, order } = resolveListRedemptionsOptions(options);
    const direction = order === "desc" ? "DESC" : "ASC";
    const rows = this.#db
      .prepare(
        `SELECT id, schemaID, data, extra, redeemedAt FROM redemptions ORDER BY redeemedAt ${direction}, id ${direction} LIMIT ? OFFSET ?`,
      )
      .all(limit ?? -1, offset);

    return rows.map((row) => rowToRedemption<Extra>(row));
  }
}

/**
 * Options for {@link sqliteConnector}.
 *
 * Pass `filename` to let the connector own a file-backed connection, or `db`
 * to share a connection the caller owns. An in-memory database must be opened
 * and migrated by the caller and passed as `db`: an owned `:memory:` connection
 * is always empty, so it could never be migrated before use.
 */
export type SqliteConnectorOptions =
  | {
      /** Database file path for a connection the connector opens and closes. */
      readonly filename: string;
    }
  | {
      /** An already-open, already-migrated connection. The caller closes it. */
      readonly db: DatabaseSync;
    };

/**
 * Connector bundle backed by a SQLite database.
 *
 * `close()` closes a connector-owned connection. For an external `db`, close
 * the database yourself.
 */
export interface SqliteConnector<Extra = unknown> extends BytKeyConnector {
  /** SQLite schema store. */
  readonly schemaStore: SqliteSchemaStore;

  /** SQLite redemption store. */
  readonly redemptionStore: SqliteRedemptionStore<Extra>;

  /**
   * Close the connector-owned database.
   *
   * Throws {@link StoreError} when the connector wraps an external database,
   * which the caller owns.
   */
  close(): void;
}

/**
 * Create a SQLite connector.
 *
 * The database must already be migrated: call {@link migrate} or apply
 * {@link sqliteSchemaSQL} first. The connector never runs DDL, even for a
 * connection it owns.
 *
 * For an in-memory database, build the connection yourself so you can migrate
 * it before connecting:
 *
 * ```ts
 * const db = new DatabaseSync(":memory:");
 * migrate(db);
 * const connector = sqliteConnector({ db });
 * ```
 *
 * @param options - Connection options.
 * @param options.filename - Database file path for a connection the connector
 * opens and closes on `close()`.
 * @param options.db - An already-open connection, which the caller closes.
 */
export function sqliteConnector<Extra = unknown>(
  options: SqliteConnectorOptions,
): SqliteConnector<Extra> {
  const external = "db" in options;
  const db = "db" in options ? options.db : new DatabaseSync(options.filename);

  try {
    assertMigrated(db);
  } catch (error) {
    if (!external) {
      db.close();
    }

    throw error;
  }

  return {
    schemaStore: new SqliteSchemaStore(db),
    redemptionStore: new SqliteRedemptionStore<Extra>(db),
    close(): void {
      if (external) {
        throw new StoreError(
          "This SQLite connector uses an external database; close it through the caller-owned connection.",
        );
      }

      db.close();
    },
  };
}
