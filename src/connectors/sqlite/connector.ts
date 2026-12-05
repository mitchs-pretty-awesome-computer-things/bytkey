/**
 * SQLite connector for BytKey, backed by the built-in `node:sqlite` module.
 *
 * The driver is synchronous, so the stores wrap it in the async store contract.
 * Migrations are explicit: the connector never runs DDL, so call `migrate` (or
 * apply {@link sqliteSchemaSQL} with your own runner) before connecting.
 *
 * `node:sqlite` needs no flag from Node 22.13 on, though 22.x prints an
 * ExperimentalWarning when it loads.
 */

import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  AbstractRedemptionStore,
  AbstractSchemaStore,
  type BytKeyConnector,
} from "../../connector.ts";
import { AlreadyRedeemedError, StoreError } from "../../errors.ts";
import {
  type ListRedemptionsOptions,
  type QueryableRedemptionStore,
  type Redemption,
  type RedemptionData,
  resolveListRedemptionsOptions,
} from "../../redemption.ts";
import type { QueryableSchemaStore, Schema, SchemaDef } from "../../schema.ts";

export interface SqliteMigration {
  readonly version: number;
  readonly file: string;
}

/**
 * Explicit so bundlers keep every `.sql` file as a real dependency and
 * `migrate` can apply only the versions a database lacks.
 */
export const SQLITE_MIGRATIONS: ReadonlyArray<SqliteMigration> = Object.freeze([
  Object.freeze({ version: 1, file: "./migrations/0001_init.sql" }),
]);

/** Schema version this module ships, matching the last entry in `SQLITE_MIGRATIONS`. */
export const SCHEMA_VERSION: number = SQLITE_MIGRATIONS.at(-1)?.version ?? 0;

const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

const BUSY_TIMEOUT_MS = 5000;

const UNIQUE_VIOLATION_MESSAGE: RegExp = /(?:primary key|unique) constraint failed/i;

const BUSY_VIOLATION_MESSAGE: RegExp = /database.* (?:locked|busy)/i;

const migrationDDLCache = new Map<string, string>();

/**
 * Read a shipped migration file, cached after its first read.
 *
 * Reading lazily keeps `import` free of filesystem access: a broken package
 * layout then fails here with {@link StoreError} instead of an `ENOENT` while
 * the module loads.
 */
function readMigrationDDL(file: string): string {
  const cached = migrationDDLCache.get(file);

  if (cached !== undefined) {
    return cached;
  }

  try {
    const ddl = readFileSync(new URL(file, import.meta.url), "utf8");
    migrationDDLCache.set(file, ddl);

    return ddl;
  } catch (error) {
    throw new StoreError(
      `Could not read the shipped SQLite migration ${file}. The @mpact/bytkey package looks incomplete: reinstall it, or apply the migration yourself with your own runner.`,
      { cause: error },
    );
  }
}

function versionRecordSQL(version: number): string {
  return `INSERT OR IGNORE INTO bytkey_migrations (version, appliedAt) VALUES (${version}, CAST(strftime('%s', 'now') AS INTEGER) * 1000);`;
}

function migrationSQL({ version, file }: SqliteMigration): string {
  return `${readMigrationDDL(file).trimEnd()}\n\n${versionRecordSQL(version)}`;
}

/**
 * The full SQLite schema: every shipped migration in order, each followed by
 * its version record.
 *
 * This is the single definition {@link migrate} applies, so running it with a
 * custom runner leaves the database in the same state. The result is one
 * multi-statement string, so the runner must accept exec-style multi-statement
 * input.
 */
export function sqliteSchemaSQL(): string {
  return `${SQLITE_MIGRATIONS.map(migrationSQL).join("\n\n")}\n`;
}

/**
 * Apply the shipped SQLite migrations a database does not have yet.
 *
 * Applies the pending entries of `SQLITE_MIGRATIONS` in version order and
 * verifies the required tables and version in one transaction, so a failure
 * rolls back and leaves the database exactly as it was. Idempotent: a database
 * already at the current schema version with the required tables gets no schema
 * changes, though the busy timeout may still be raised. A database recorded at
 * the current version but missing required tables is rejected before any write,
 * because re-creating tables cannot restore the rows they held. A database
 * recorded at a newer version is rejected before any write, since this library
 * cannot know its shape. A closed connection throws the driver's raw error.
 */
export function migrate(db: DatabaseSync): void {
  assertDatabaseSync(db, "migrate");

  const version = readSchemaVersion(db);

  if (version > SCHEMA_VERSION) {
    throw new StoreError(newerVersionMessage(version));
  }

  if (version === SCHEMA_VERSION && !hasRequiredTables(db)) {
    throw new StoreError(currentVersionMissingTablesMessage());
  }

  ensureBusyTimeout(db);

  if (version === SCHEMA_VERSION) {
    return;
  }

  // An empty or NULL version table reads as 0, so it re-applies every
  // migration; each migration is idempotent.
  const pending = SQLITE_MIGRATIONS.filter((migration) => migration.version > version);

  try {
    db.exec("BEGIN");
  } catch (error) {
    throw new StoreError(
      "Could not start the BytKey SQLite migration transaction. The connection is already in a transaction.",
      { cause: error },
    );
  }

  try {
    for (const migration of pending) {
      db.exec(migrationSQL(migration));
    }

    assertMigrated(db);
    db.exec("COMMIT");
  } catch (error) {
    rollbackQuietly(db);

    if (error instanceof StoreError) {
      throw error;
    }

    if (isBusyError(error)) {
      throw busyStoreError(error);
    }

    throw new StoreError(
      `Could not apply the BytKey SQLite migration for schema version ${SCHEMA_VERSION}. Existing tables may use an incompatible shape.`,
      { cause: error },
    );
  }
}

/**
 * Roll back the migration transaction without masking the failure that brought
 * us here, since SQLite may already have ended it.
 */
function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK");
  } catch {
    // Keep the original error when the transaction is already gone.
  }
}

const DAMAGED_MIGRATION_TABLE_MESSAGE =
  "Could not read the BytKey schema version from SQLite. The bytkey_migrations table may be damaged: inspect and restore it.";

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

  let version: number;

  try {
    const row = db.prepare("SELECT max(version) AS version FROM bytkey_migrations").get();
    version = Number(row?.version ?? 0);
  } catch (error) {
    throw new StoreError(DAMAGED_MIGRATION_TABLE_MESSAGE, { cause: error });
  }

  if (!Number.isInteger(version)) {
    throw new StoreError(DAMAGED_MIGRATION_TABLE_MESSAGE);
  }

  return version;
}

function newerVersionMessage(version: number): string {
  return `SQLite database is at BytKey schema version ${version}, but this version of @mpact/bytkey supports version ${SCHEMA_VERSION}. Upgrade @mpact/bytkey to read it.`;
}

function missingTablesMessage(): string {
  return `SQLite database is missing the BytKey tables for schema version ${SCHEMA_VERSION}. Call migrate(db) from @mpact/bytkey/sqlite, or apply sqliteSchemaSQL() with your own migration runner, before creating the connector. For an in-memory database, open it with new DatabaseSync(':memory:'), call migrate(db), then pass it as { db }.`;
}

function currentVersionMissingTablesMessage(): string {
  return `SQLite database records BytKey schema version ${SCHEMA_VERSION} but is missing required tables. migrate(db) will not repair it: restore the missing tables, or apply sqliteSchemaSQL() with your own migration runner to a fresh database.`;
}

function assertDatabaseSync(value: unknown, context: string): asserts value is DatabaseSync {
  if (!(value instanceof DatabaseSync)) {
    throw new TypeError(`${context} requires an open node:sqlite DatabaseSync`);
  }
}

/**
 * Rebuild a schema record from its stored row.
 *
 * Stored rows are trusted as this connector wrote them: a damaged or tampered
 * row is not validated and may throw a raw error while being rebuilt.
 */
function rowToSchema(row: Record<string, SQLOutputValue>): Schema {
  const definition: SchemaDef = JSON.parse(String(row.definition));

  return { ...definition, id: String(row.id) };
}

/**
 * Rebuild a redemption record from its stored values.
 *
 * A `null` `extra` column means no extra was supplied, while a JSON `null`
 * means `null` was stored as the value. Stored rows are trusted as this
 * connector wrote them: a damaged or tampered row is not validated and may
 * throw a raw error while being rebuilt.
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
 * `node:sqlite` sets a numeric `errcode` as well as a message, and either is
 * enough to recognize the violation.
 */
function isUniqueConstraintError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const errcode = Reflect.get(error, "errcode");
  const message = Reflect.get(error, "message");

  return (
    errcode === SQLITE_CONSTRAINT_PRIMARYKEY ||
    errcode === SQLITE_CONSTRAINT_UNIQUE ||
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

/**
 * Raise the connection's busy timeout, but never lower one the caller set
 * higher.
 */
function ensureBusyTimeout(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA busy_timeout").get();

  if (Number(row?.["timeout"] ?? 0) < BUSY_TIMEOUT_MS) {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }
}

const REQUIRED_TABLES: ReadonlyArray<string> = [
  "bytkey_schemas",
  "bytkey_redemptions",
  "bytkey_migrations",
];

/**
 * Check that the tables exist, so a database left by another version fails
 * here instead of at the first write. Only names are checked: a hand-altered
 * column layout is out of scope and surfaces as a raw SQLite error at query
 * time.
 */
function hasRequiredTables(db: DatabaseSync): boolean {
  const statement = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");

  return REQUIRED_TABLES.every((table) => statement.get(table) !== undefined);
}

/**
 * Check that the database holds the required tables at this schema version,
 * failing with a helpful error otherwise.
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
   * Insert the schema, ignoring a duplicate id: the id derives from the
   * definition, so an existing row already holds this definition.
   */
  protected async persistSchema(schema: Schema): Promise<void> {
    const definition = JSON.stringify({ name: schema.name, fields: schema.fields });

    try {
      this.#db
        .prepare("INSERT OR IGNORE INTO bytkey_schemas (id, definition) VALUES (?, ?)")
        .run(schema.id, definition);
    } catch (error) {
      if (isBusyError(error)) {
        throw busyStoreError(error);
      }

      throw error;
    }
  }

  async getByID(id: string): Promise<Schema | null> {
    const row = this.#db.prepare("SELECT id, definition FROM bytkey_schemas WHERE id = ?").get(id);

    return row === undefined ? null : rowToSchema(row);
  }

  async listSchemas(): Promise<ReadonlyArray<Schema>> {
    const rows = this.#db.prepare("SELECT id, definition FROM bytkey_schemas").all();

    return rows.map(rowToSchema);
  }

  async findSchemasByName(name: string): Promise<ReadonlyArray<Schema>> {
    const rows = this.#db
      .prepare(
        "SELECT id, definition FROM bytkey_schemas WHERE json_extract(definition, '$.name') = ?",
      )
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
 * Reads and the returned record are rebuilt from stored values, so neither
 * aliases caller input.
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
          "INSERT INTO bytkey_redemptions (id, schemaID, data, extra, redeemedAt) VALUES (?, ?, ?, ?, ?)",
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
    return this.#db.prepare("SELECT 1 FROM bytkey_redemptions WHERE id = ?").get(id) !== undefined;
  }

  async getRedemptionByID(id: string): Promise<Redemption<Schema, Extra> | null> {
    const row = this.#db
      .prepare("SELECT id, schemaID, data, extra, redeemedAt FROM bytkey_redemptions WHERE id = ?")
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
        `SELECT id, schemaID, data, extra, redeemedAt FROM bytkey_redemptions ORDER BY redeemedAt ${direction}, id ${direction} LIMIT ? OFFSET ?`,
      )
      // SQLite reads a negative LIMIT as "no limit", which stands in for an omitted limit.
      .all(limit ?? -1, offset);

    return rows.map((row) => rowToRedemption<Schema, Extra>(row));
  }
}

/**
 * Options for {@link sqliteConnector}.
 *
 * Pass `filename` to let the connector own a file-backed connection, or `db` to
 * share an open connection the caller owns. An in-memory database must be
 * opened and migrated by the caller and passed as `db`.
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
   * Close the connector-owned database. Calling it more than once is a no-op.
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
 * TypeScript cannot catch `{}`, `{ filename: undefined }`, or both keys at
 * runtime, so each is rejected with a {@link TypeError}.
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
 * Only the write paths map busy and locked failures to {@link StoreError}.
 * Reads, and any failure that is not busy or a unique violation, surface the
 * driver's raw error, including under contention or on a closed connection.
 * Construction surfaces the driver's raw error on a closed connection too.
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

  let closed = false;

  return {
    schemaStore: new SqliteSchemaStore(db),
    redemptionStore: new SqliteRedemptionStore<Extra>(db),
    close(): void {
      if (!owned) {
        throw new StoreError(
          "This SQLite connector uses an external database; close it through the caller-owned connection.",
        );
      }

      if (closed) {
        return;
      }

      db.close();
      closed = true;
    },
  };
}
