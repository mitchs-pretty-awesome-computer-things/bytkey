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
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

const BUSY_TIMEOUT_MS = 5000;

const UNIQUE_VIOLATION_CODES: ReadonlySet<string> = new Set([
  "ERR_SQLITE_CONSTRAINT_PRIMARYKEY",
  "ERR_SQLITE_CONSTRAINT_UNIQUE",
]);

/** Some bindings lowercase SQLite's message, so match case-insensitively. */
const UNIQUE_VIOLATION_MESSAGE: RegExp = /(?:primary key|unique) constraint failed/i;

const BUSY_VIOLATION_MESSAGE: RegExp = /database is (?:locked|busy)/i;

let cachedMigrationDDL: string | undefined;

/**
 * Read the shipped DDL for the current schema version, cached after the first read.
 *
 * Reading lazily keeps `import` free of filesystem access: a broken package
 * layout then fails here with {@link StoreError} instead of an `ENOENT` while
 * the module loads.
 */
function readMigrationDDL(): string {
  if (cachedMigrationDDL !== undefined) {
    return cachedMigrationDDL;
  }

  try {
    cachedMigrationDDL = readFileSync(
      new URL("./sqlite/migrations/0001_init.sql", import.meta.url),
      "utf8",
    );
  } catch (error) {
    throw new StoreError(
      "Could not read the shipped SQLite migration 0001_init.sql. The @mpact/bytkey package looks incomplete: reinstall it, or apply the migration yourself with your own runner.",
      { cause: error },
    );
  }

  return cachedMigrationDDL;
}

function versionRecordSQL(): string {
  return `INSERT OR IGNORE INTO bytkey_migrations (version, appliedAt) VALUES (${SCHEMA_VERSION}, CAST(strftime('%s', 'now') AS INTEGER) * 1000);`;
}

/**
 * Read the SQL for the current schema version, cached after the first read.
 *
 * The script is the DDL followed by the version record, so applying it with a
 * custom runner leaves the database in the same state as {@link migrate}.
 */
export function sqliteSchemaSQL(): string {
  return `${readMigrationDDL().trimEnd()}\n\n${versionRecordSQL()}\n`;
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
  assertDatabaseSync(db, "migrate");

  const version = readSchemaVersion(db);

  if (version > SCHEMA_VERSION) {
    throw new StoreError(newerVersionMessage(version));
  }

  if (version === SCHEMA_VERSION) {
    if (!hasRequiredTables(db)) {
      throw new StoreError(missingTablesMessage());
    }

    return;
  }

  try {
    db.exec(readMigrationDDL());
  } catch (error) {
    throw new StoreError(
      `Could not apply the BytKey SQLite migration for schema version ${SCHEMA_VERSION}. Existing tables may use an incompatible shape.`,
      { cause: error },
    );
  }

  if (!hasRequiredTables(db)) {
    throw new StoreError(missingTablesMessage());
  }

  db.exec(versionRecordSQL());
}

/**
 * Read the applied BytKey schema version, or 0 when none is recorded.
 */
function readSchemaVersion(db: DatabaseSync): number {
  try {
    const table = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bytkey_migrations'")
      .get();

    if (table === undefined) {
      return 0;
    }

    const row = db.prepare("SELECT max(version) AS version FROM bytkey_migrations").get();
    const version = Number(row?.version ?? 0);

    if (!Number.isInteger(version) || version < 0) {
      throw new StoreError(
        "SQLite table bytkey_migrations holds an invalid version value. Inspect the table or reapply the migration.",
      );
    }

    return version;
  } catch (error) {
    if (error instanceof StoreError) {
      throw error;
    }

    throw new StoreError(
      "Could not read the BytKey schema version from SQLite. The bytkey_migrations table may be damaged: inspect it or reapply the migration.",
      { cause: error },
    );
  }
}

function newerVersionMessage(version: number): string {
  return `SQLite database is at BytKey schema version ${version}, but this version of @mpact/bytkey supports version ${SCHEMA_VERSION}. Upgrade @mpact/bytkey to read it.`;
}

function missingTablesMessage(): string {
  return `SQLite database is missing the BytKey tables for schema version ${SCHEMA_VERSION}. Call migrate(db) from @mpact/bytkey/sqlite, or apply sqliteSchemaSQL() with your own migration runner, before creating the connector. For an in-memory database, open it with new DatabaseSync(':memory:'), call migrate(db), then pass it as { db }.`;
}

function assertDatabaseSync(value: unknown, context: string): asserts value is DatabaseSync {
  if (typeof value !== "object" || value === null) {
    throw new TypeError(`${context} requires an open node:sqlite DatabaseSync`);
  }

  if (
    typeof Reflect.get(value, "prepare") !== "function" ||
    typeof Reflect.get(value, "exec") !== "function" ||
    typeof Reflect.get(value, "close") !== "function"
  ) {
    throw new TypeError(
      `${context} requires an open node:sqlite DatabaseSync with prepare, exec, and close methods`,
    );
  }
}

/**
 * Rebuild a schema record from its stored row.
 */
function rowToSchema(row: Record<string, SQLOutputValue>): Schema {
  const definition: SchemaDef = JSON.parse(String(row.definition));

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
  const { extra } = row;

  return {
    id: String(row.id),
    schemaID: String(row.schemaID),
    redeemedAt: new Date(Number(row.redeemedAt)),
    data: JSON.parse(String(row.data)),
    ...(extra === null ? {} : { extra: JSON.parse(String(extra)) }),
  };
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

  const errcode = Reflect.get(error, "errcode");
  const code = Reflect.get(error, "code");
  const message = Reflect.get(error, "message");

  return (
    errcode === SQLITE_CONSTRAINT_PRIMARYKEY ||
    errcode === SQLITE_CONSTRAINT_UNIQUE ||
    (typeof code === "string" && UNIQUE_VIOLATION_CODES.has(code)) ||
    (typeof message === "string" && UNIQUE_VIOLATION_MESSAGE.test(message))
  );
}

function isBusyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const errcode = Reflect.get(error, "errcode");
  const message = Reflect.get(error, "message");

  return (
    errcode === SQLITE_BUSY ||
    errcode === SQLITE_LOCKED ||
    (typeof message === "string" && BUSY_VIOLATION_MESSAGE.test(message))
  );
}

function busyStoreError(error: unknown): StoreError {
  return new StoreError(
    `SQLite database is locked; another connection held a write lock longer than ${BUSY_TIMEOUT_MS} ms. Retry the operation.`,
    { cause: error },
  );
}

function ensureBusyTimeout(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA busy_timeout").get();
  const current = Number(row?.["timeout"] ?? 0);

  if (!Number.isFinite(current) || current < BUSY_TIMEOUT_MS) {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }
}

/**
 * Tables the current schema version creates.
 */
const REQUIRED_TABLES: ReadonlyArray<string> = ["schemas", "redemptions", "bytkey_migrations"];

/**
 * Check that the tables exist, so a database left by another version fails
 * here instead of at the first write. Column shapes are not enforced: a
 * hand-edited schema is out of scope for this connector.
 */
function hasRequiredTables(db: DatabaseSync): boolean {
  const statement = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");

  return REQUIRED_TABLES.every((table) => statement.get(table) !== undefined);
}

/**
 * Fail fast when the database is not migrated to this schema version.
 */
function assertMigrated(db: DatabaseSync): void {
  const version = readSchemaVersion(db);

  if (version > SCHEMA_VERSION) {
    throw new StoreError(newerVersionMessage(version));
  }

  if (version !== SCHEMA_VERSION || !hasRequiredTables(db)) {
    throw new StoreError(missingTablesMessage());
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

  /**
   * Insert the schema, treating a duplicate id as a no-op.
   *
   * The schema id derives from the definition, so a stored row with the same id
   * already holds this definition.
   */
  protected async persistSchema(schema: Schema): Promise<void> {
    const definition = JSON.stringify({ name: schema.name, fields: schema.fields });

    try {
      this.#db
        .prepare("INSERT INTO schemas (id, definition) VALUES (?, ?)")
        .run(schema.id, definition);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return;
      }

      if (isBusyError(error)) {
        throw busyStoreError(error);
      }

      throw error;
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
      data: JSON.stringify(data),
      extra: extra === undefined ? null : JSON.stringify(extra),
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

      if (isBusyError(error)) {
        throw busyStoreError(error);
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
 * and migrated by the caller and passed as `db`: an owned `:memory:` filename is
 * rejected because that connection is always empty, so it could never be
 * migrated before use.
 *
 * The connector raises a lower busy timeout on the connection to 5 seconds, so
 * writes from other connections wait instead of failing with a raw
 * "database is locked" error.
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
 * `Extra` is stored as JSON text, so it must be JSON-serializable: a circular
 * value throws the natural `TypeError` from `JSON.stringify`. Omitting `extra`
 * leaves the column `NULL`, while an explicit `null` is stored as JSON `null`,
 * and the two stay distinct on read.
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
    assertDatabaseSync(db, "sqliteConnector option `db`");

    return { db, owned: false };
  }

  if (typeof filename !== "string" || filename.length === 0) {
    throw new TypeError(
      "sqliteConnector requires a non-empty `filename` or an open `db`. For an in-memory database, open it with new DatabaseSync(':memory:'), call migrate(db), then pass { db }.",
    );
  }

  if (isMemoryDatabaseFilename(filename)) {
    throw new TypeError(
      "sqliteConnector cannot own an in-memory database: an owned connection would be empty and could never be migrated. Open it with new DatabaseSync(':memory:'), call migrate(db), then pass { db }.",
    );
  }

  return { db: new DatabaseSync(filename), owned: true };
}

function isMemoryDatabaseFilename(filename: string): boolean {
  return filename === ":memory:" || filename.startsWith("file::memory:");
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
    ensureBusyTimeout(db);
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
