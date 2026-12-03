/**
 * SQLite connector for BytKey, backed by the built-in `node:sqlite` module.
 *
 * The driver is synchronous, so the stores wrap it in the async store contract.
 * Migrations are explicit and versioned: the connector never runs DDL, so call
 * `migrate` (or apply the SQL from {@link sqliteSchemaSQL} with your own runner)
 * before connecting. For an in-memory database, open it yourself, migrate it,
 * then pass it as `db`.
 *
 * `node:sqlite` needs no flag from Node 22.13 on, though Node 22 still prints an
 * ExperimentalWarning when it loads.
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

/** Schema version this module ships, matching `migrations/0001_init.sql`. */
const SCHEMA_VERSION = 1;

const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const SQLITE_CONSTRAINT_UNIQUE = 2067;

const UNIQUE_VIOLATION_CODES: ReadonlySet<string> = new Set([
  "ERR_SQLITE_CONSTRAINT_PRIMARYKEY",
  "ERR_SQLITE_CONSTRAINT_UNIQUE",
]);

/** Covers both messages SQLite uses for a duplicate id. */
const UNIQUE_VIOLATION_MESSAGE: RegExp = /(?:PRIMARY KEY|UNIQUE) constraint failed/;

let cachedSchemaSQL: string | undefined;

/**
 * Read the SQL for the current schema version, cached after the first read.
 *
 * Reading lazily keeps `import` free of filesystem access: a broken package
 * layout then fails here with {@link StoreError} instead of an `ENOENT` while
 * the module loads.
 */
export function sqliteSchemaSQL(): string {
  if (cachedSchemaSQL !== undefined) {
    return cachedSchemaSQL;
  }

  try {
    cachedSchemaSQL = readFileSync(
      new URL("./sqlite/migrations/0001_init.sql", import.meta.url),
      "utf8",
    );
  } catch (error) {
    throw new StoreError(
      "Could not read the shipped SQLite migration 0001_init.sql. The @mpact/bytkey package looks incomplete: reinstall it, or apply the migration yourself with your own runner.",
      { cause: error },
    );
  }

  return cachedSchemaSQL;
}

/**
 * Apply the shipped SQLite migration.
 *
 * Idempotent: a database already at the current schema version is left
 * untouched. A database recorded at a newer version is rejected, since this
 * library cannot know its shape. The connector does not call this itself, so
 * apply it before connecting.
 */
export function migrate(db: DatabaseSync): void {
  const version = readSchemaVersion(db);

  if (version > SCHEMA_VERSION) {
    throw new StoreError(newerVersionMessage(version));
  }

  if (version === SCHEMA_VERSION) {
    return;
  }

  db.exec(sqliteSchemaSQL());
}

/**
 * Read the applied BytKey schema version, or 0 when none is recorded.
 */
function readSchemaVersion(db: DatabaseSync): number {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bytkey_migrations'")
    .get();

  if (table === undefined) {
    return 0;
  }

  const row = db.prepare("SELECT max(version) AS version FROM bytkey_migrations").get();

  return Number(row?.version ?? 0);
}

function newerVersionMessage(version: number): string {
  return `SQLite database is at BytKey schema version ${version}, but this version of @mpact/bytkey supports version ${SCHEMA_VERSION}. Upgrade @mpact/bytkey to read it.`;
}

/**
 * Parse a stored JSON column, reporting corruption as a store failure.
 */
function parseStoredJSON<T>(value: SQLOutputValue, column: string): T {
  try {
    return JSON.parse(String(value)) as T;
  } catch (error) {
    throw new StoreError(`SQLite column "${column}" does not hold valid JSON`, { cause: error });
  }
}

/**
 * Serialize a value for storage, reporting unsupported values as store failures.
 */
function serializeJSON(value: unknown, label: string): string {
  let serialized: string | undefined;

  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new StoreError(`${label} must be JSON-serializable`, { cause: error });
  }

  if (serialized === undefined) {
    throw new StoreError(`${label} must be JSON-serializable`);
  }

  return serialized;
}

/**
 * Validate a stored schema row.
 */
function rowToSchema(row: Record<string, SQLOutputValue>): Schema {
  const definition = parseStoredJSON<SchemaDef>(row.definition, "definition");

  return { ...definition, id: String(row.id) };
}

/**
 * Rebuild a redemption record from its stored values.
 *
 * A `null` `extra` column means no extra was supplied, while a JSON `null`
 * means `null` was stored as the value.
 */
function rowToRedemption<T extends SchemaDef, Extra>(
  row: Record<string, SQLOutputValue>,
): Redemption<T, Extra> {
  const extra = row.extra;

  return {
    id: String(row.id),
    schemaID: String(row.schemaID),
    redeemedAt: new Date(Number(row.redeemedAt)),
    data: parseStoredJSON<RedemptionData<T>>(row.data, "data"),
    ...(extra === null ? {} : { extra: parseStoredJSON<Extra>(extra, "extra") }),
  };
}

/**
 * Serialize an extra payload, keeping "absent" distinct from a stored `null`.
 */
function serializeExtra<Extra>(extra: Extra | undefined): string | null {
  return extra === undefined ? null : serializeJSON(extra, "SQLite redemption extra");
}

/**
 * Detect the primary-key and unique-constraint failures the inserts can raise.
 *
 * `node:sqlite` sets a numeric `errcode`, while other SQLite bindings may only
 * set the string `code`, and the message differs between a duplicate id and a
 * duplicate unique column, so all three are checked.
 */
function isUniqueConstraintError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const { errcode, code, message } = error as {
    errcode?: unknown;
    code?: unknown;
    message?: unknown;
  };

  return (
    errcode === SQLITE_CONSTRAINT_PRIMARYKEY ||
    errcode === SQLITE_CONSTRAINT_UNIQUE ||
    (typeof code === "string" && UNIQUE_VIOLATION_CODES.has(code)) ||
    (typeof message === "string" && UNIQUE_VIOLATION_MESSAGE.test(message))
  );
}

/**
 * Tables and columns the current schema version expects, in creation order.
 */
const CURRENT_TABLE_SHAPE: ReadonlyArray<{
  readonly table: string;
  readonly columns: ReadonlyArray<string>;
}> = [
  { table: "schemas", columns: ["id", "definition"] },
  { table: "redemptions", columns: ["id", "schemaID", "data", "extra", "redeemedAt"] },
];

/**
 * Check the tables and columns, so a database left by another version fails
 * here instead of at the first write.
 */
function hasCurrentTableShape(db: DatabaseSync): boolean {
  return CURRENT_TABLE_SHAPE.every(({ table, columns }) => {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all();

    return rows.map((row) => String(row.name)).join(",") === columns.join(",");
  });
}

/**
 * Fail fast when the database is not migrated to this schema version.
 */
function assertMigrated(db: DatabaseSync): void {
  const version = readSchemaVersion(db);

  if (version > SCHEMA_VERSION) {
    throw new StoreError(newerVersionMessage(version));
  }

  if (version !== SCHEMA_VERSION || !hasCurrentTableShape(db)) {
    throw new StoreError(
      `SQLite database is missing the BytKey tables for schema version ${SCHEMA_VERSION}, or their columns do not match. Call migrate(db) from @mpact/bytkey/sqlite, or apply sqliteSchemaSQL() with your own migration runner, before creating the connector. For an in-memory database, open it with new DatabaseSync(':memory:'), call migrate(db), then pass it as { db }.`,
    );
  }
}

/**
 * SQLite implementation of `SchemaStore`.
 *
 * The stored definition JSON is the single source of truth: the schema name is
 * read from it with `json_extract`, so no denormalized name column can drift.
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
    const definition = serializeJSON(
      { name: schema.name, fields: schema.fields },
      "SQLite schema definition",
    );

    try {
      this.#db
        .prepare("INSERT INTO schemas (id, definition) VALUES (?, ?)")
        .run(schema.id, definition);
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
    const rows = this.#db
      .prepare("SELECT id, definition FROM schemas WHERE json_extract(definition, '$.name') = ?")
      .all(name);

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
 * Reads build fresh records from the row, and a successful redemption returns a
 * record rebuilt from what was stored, so neither aliases caller input.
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
    const stored = {
      id,
      schemaID,
      data: serializeJSON(data, "SQLite redemption data"),
      extra: serializeExtra(extra),
      redeemedAt: redemption.redeemedAt.getTime(),
    };

    try {
      this.#db
        .prepare(
          "INSERT INTO redemptions (id, schemaID, data, extra, redeemedAt) VALUES (?, ?, ?, ?, ?)",
        )
        .run(stored.id, stored.schemaID, stored.data, stored.extra, stored.redeemedAt);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new AlreadyRedeemedError(`Code ${id} has already been redeemed`, id, {
          cause: error,
        });
      }

      throw error;
    }

    return rowToRedemption<T, Extra>(stored);
  }

  async isRedeemed(id: string): Promise<boolean> {
    return this.#db.prepare("SELECT 1 FROM redemptions WHERE id = ?").get(id) !== undefined;
  }

  async getRedemptionByID(id: string): Promise<Redemption<Schema, Extra> | null> {
    const row = this.#db
      .prepare("SELECT id, schemaID, data, extra, redeemedAt FROM redemptions WHERE id = ?")
      .get(id);

    return row === undefined ? null : rowToRedemption<Schema, Extra>(row);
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
      // SQLite reads a negative LIMIT as "no limit", which stands in for an omitted limit.
      .all(limit ?? -1, offset);

    return rows.map((row) => rowToRedemption<Schema, Extra>(row));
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

interface ResolvedDatabase {
  readonly db: DatabaseSync;
  readonly owned: boolean;
}

/**
 * Validate the options union and open the connection it asks for.
 *
 * The union alone cannot catch `{}`, `{ filename: undefined }`, or both keys at
 * runtime, so each is rejected with a {@link TypeError} instead of silently
 * building a temporary database.
 */
function resolveDatabase(options: SqliteConnectorOptions): ResolvedDatabase {
  if (typeof options !== "object" || options === null) {
    throw new TypeError(
      "sqliteConnector requires an options object: pass { filename } for a file the connector owns, or { db } for a connection you own.",
    );
  }

  const { filename, db }: { readonly filename?: unknown; readonly db?: unknown } = options;

  if (filename !== undefined && db !== undefined) {
    throw new TypeError("sqliteConnector accepts either { filename } or { db }, not both");
  }

  if (db !== undefined) {
    if (typeof db !== "object" || db === null) {
      throw new TypeError("sqliteConnector option `db` must be an open node:sqlite DatabaseSync");
    }

    return { db: db as DatabaseSync, owned: false };
  }

  if (typeof filename !== "string" || filename.length === 0) {
    throw new TypeError(
      "sqliteConnector requires a non-empty `filename` or an open `db`. For an in-memory database, open it with new DatabaseSync(':memory:'), call migrate(db), then pass { db }.",
    );
  }

  return { db: new DatabaseSync(filename), owned: true };
}

/**
 * Create a SQLite connector.
 *
 * The database must already be migrated: call {@link migrate} or apply the SQL
 * from {@link sqliteSchemaSQL} first. The connector never runs DDL, even for a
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
  const { db, owned } = resolveDatabase(options);

  try {
    assertMigrated(db);
  } catch (error) {
    if (owned) {
      db.close();
    }

    throw error;
  }

  return {
    schemaStore: new SqliteSchemaStore(db),
    redemptionStore: new SqliteRedemptionStore<Extra>(db),
    close(): void {
      if (!owned) {
        throw new StoreError(
          "This SQLite connector uses an external database; close it through the caller-owned connection.",
        );
      }

      db.close();
    },
  };
}
