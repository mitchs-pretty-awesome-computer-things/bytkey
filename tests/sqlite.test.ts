import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SqliteConnector,
  type SqliteConnectorOptions,
  SqliteRedemptionStore,
  migrate,
  sqliteSchemaSQL,
} from "../src/connectors/sqlite/connector.ts";
import { AlreadyRedeemedError, decode, mint, StoreError } from "../src/index.ts";
import {
  conformanceData,
  conformanceSchema,
  conformanceSchemaDef,
  conformanceSecret,
  runStoreConformance,
} from "./store-conformance.ts";

const databases: Array<DatabaseSync> = [];
const tempDirs: Array<string> = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    try {
      db.close();
    } catch {
      // A test may have closed its external connection already.
    }
  }

  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function memoryDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  migrate(db);
  return db;
}

function connectorFor(db: DatabaseSync): SqliteConnector {
  return new SqliteConnector({ db });
}

function tempDatabasePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "bytkey-sqlite-"));
  tempDirs.push(dir);
  return join(dir, "bytkey.db");
}

function schemaObjectNames(db: DatabaseSync, kind: "table" | "index"): Array<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%'")
    .all(kind);

  return rows.map((row) => String(row.name)).toSorted();
}

function captureError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }

  throw new Error("expected the call to throw");
}

runStoreConformance("sqlite", () => connectorFor(memoryDatabase()));

describe("SqliteConnector extras", () => {
  it("stores extra as a snapshot, not a reference", async () => {
    const { redemptionStore } = new SqliteConnector<{ note: string }>({ db: memoryDatabase() });
    const extra = { note: "first redemption" };
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);

    const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret, extra);
    extra.note = "mutated after redeem";

    expect(record.extra).toEqual({ note: "first redemption" });
    await expect(
      redemptionStore.getRedemption(record.id, conformanceSchema),
    ).resolves.toMatchObject({
      extra: { note: "first redemption" },
    });
  });
});

describe("sqlite migrations", () => {
  it("throws a helpful error when the tables are missing", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);

    expect(() => new SqliteConnector({ db })).toThrow(StoreError);
    expect(() => new SqliteConnector({ db })).toThrow(/migrate/);
    expect(() => new SqliteConnector({ db })).toThrow(/new DatabaseSync\(':memory:'\)/);

    expect(db.prepare("SELECT 1 AS one").get()).toEqual({ one: 1 });
  });

  it("does not leave an owned connection open when tables are missing", () => {
    const filename = tempDatabasePath();

    expect(() => new SqliteConnector({ filename })).toThrow(StoreError);

    const db = new DatabaseSync(filename);
    databases.push(db);
    migrate(db);
    expect(db.prepare("SELECT 1 AS one").get()).toEqual({ one: 1 });
  });

  it("applies the migration idempotently", async () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);

    migrate(db);
    migrate(db);

    const { schemaStore } = connectorFor(db);
    await schemaStore.registerSchema(conformanceSchemaDef);
    await expect(schemaStore.getByID(conformanceSchema.id)).resolves.toMatchObject({
      id: conformanceSchema.id,
    });
  });

  it("exposes the SQL for custom migration runners", async () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);

    expect(sqliteSchemaSQL()).toContain("CREATE TABLE IF NOT EXISTS bytkey_schemas");
    expect(sqliteSchemaSQL()).toContain("CREATE TABLE IF NOT EXISTS bytkey_redemptions");
    expect(sqliteSchemaSQL()).toContain("CREATE TABLE IF NOT EXISTS bytkey_migrations");

    db.exec(sqliteSchemaSQL());
    db.exec(sqliteSchemaSQL());

    const { schemaStore } = connectorFor(db);
    await schemaStore.registerSchema(conformanceSchemaDef);
    await expect(schemaStore.getByID(conformanceSchema.id)).resolves.toMatchObject({
      id: conformanceSchema.id,
    });
  });

  it("wraps a damaged migration table in StoreError", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    db.exec("CREATE TABLE bytkey_migrations (other TEXT)");

    expect(() => new SqliteConnector({ db })).toThrow(StoreError);
  });

  it("wraps a non-integer schema version in StoreError", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    db.exec("CREATE TABLE bytkey_migrations (version, appliedAt INTEGER NOT NULL)");
    db.exec("INSERT INTO bytkey_migrations (version, appliedAt) VALUES ('not-a-version', 0)");

    expect(() => migrate(db)).toThrow(StoreError);
    expect(() => migrate(db)).toThrow(/damaged/);
    expect(() => new SqliteConnector({ db })).toThrow(/damaged/);
  });

  it("rejects a database from a newer schema version", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    db.exec(sqliteSchemaSQL());
    db.exec("DELETE FROM bytkey_migrations");
    db.exec("INSERT INTO bytkey_migrations (version, appliedAt) VALUES (2, 0)");

    expect(() => migrate(db)).toThrow(StoreError);
    expect(() => migrate(db)).toThrow(/schema version 2/);
    expect(db.prepare("SELECT version FROM bytkey_migrations").all()).toEqual([{ version: 2 }]);
    expect(() => new SqliteConnector({ db })).toThrow(/schema version 2/);
  });

  it("rejects a newer schema version before BEGIN or any write", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    db.exec("CREATE TABLE bytkey_migrations (version INTEGER PRIMARY KEY, appliedAt INTEGER)");
    db.exec("INSERT INTO bytkey_migrations (version, appliedAt) VALUES (2, 0)");
    const exec = vi.spyOn(db, "exec");

    expect(() => migrate(db)).toThrow(/schema version 2/);
    expect(
      exec.mock.calls.some(
        ([sql]) =>
          typeof sql === "string" &&
          /^\s*(?:BEGIN|CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|PRAGMA)\b/i.test(sql),
      ),
    ).toBe(false);
  });

  it("rejects tables whose schema version was not recorded and re-applies it", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    migrate(db);
    db.exec("DELETE FROM bytkey_migrations");

    expect(() => new SqliteConnector({ db })).toThrow(/schema version/);

    migrate(db);
    expect(() => new SqliteConnector({ db })).not.toThrow();
  });

  it("fails without repairing when required tables are missing at the current version", async () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    migrate(db);

    const { schemaStore, redemptionStore } = connectorFor(db);
    await schemaStore.registerSchema(conformanceSchemaDef);
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);
    const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret);

    db.exec("DROP TABLE bytkey_schemas");
    const exec = vi.spyOn(db, "exec");

    expect(() => migrate(db)).toThrow(StoreError);
    expect(() => migrate(db)).toThrow(/will not repair/);
    expect(() => migrate(db)).toThrow(/missing required tables/);

    expect(exec).not.toHaveBeenCalled();
    expect(schemaObjectNames(db, "table")).toEqual(["bytkey_migrations", "bytkey_redemptions"]);
    expect(db.prepare("SELECT version FROM bytkey_migrations").all()).toEqual([{ version: 1 }]);
    expect(db.prepare("SELECT id FROM bytkey_redemptions").all()).toEqual([{ id: record.id }]);
  });

  it("surfaces the driver's raw error for a closed connection", () => {
    const db = new DatabaseSync(":memory:");
    migrate(db);
    db.close();

    const migrationError = captureError(() => migrate(db));
    const constructorError = captureError(() => new SqliteConnector({ db }));

    expect(migrationError).not.toBeInstanceOf(StoreError);
    expect(constructorError).not.toBeInstanceOf(StoreError);
    expect((migrationError as { readonly code?: string }).code).toBe("ERR_INVALID_STATE");
    expect((constructorError as { readonly code?: string }).code).toBe("ERR_INVALID_STATE");
  });

  it("rejects migrating inside an existing transaction with StoreError", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    db.exec("BEGIN");

    try {
      expect(() => migrate(db)).toThrow(StoreError);
      expect(() => migrate(db)).toThrow(/already in a transaction/);
      expect(
        db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table'").get(),
      ).toEqual({ count: 0 });
    } finally {
      db.exec("ROLLBACK");
    }
  });

  it("rolls back every change when a migration fails partway", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    db.exec("CREATE TABLE bytkey_schemas (id TEXT PRIMARY KEY)");

    let failure: unknown;

    try {
      migrate(db);
    } catch (error) {
      failure = error;
    }

    if (!(failure instanceof StoreError)) {
      throw new Error(`expected StoreError, received ${String(failure)}`);
    }

    expect(failure.cause).toBeInstanceOf(Error);
    expect(schemaObjectNames(db, "table")).toEqual(["bytkey_schemas"]);
    expect(schemaObjectNames(db, "index")).toEqual([]);
    expect(() => {
      db.exec("BEGIN");
      db.exec("COMMIT");
    }).not.toThrow();
  });
});

describe("sqlite connection lifecycle", () => {
  it("persists records across an owned close and an external reopen", async () => {
    const filename = tempDatabasePath();
    const migrationConnection = new DatabaseSync(filename);
    databases.push(migrationConnection);
    migrate(migrationConnection);

    const first = new SqliteConnector({ filename });
    await first.schemaStore.registerSchema(conformanceSchemaDef);
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);
    const record = await first.redemptionStore.redeem(conformanceSchema, code, conformanceSecret);
    first.close();

    await expect(first.redemptionStore.isRedeemed(record.id)).rejects.toThrow(/not open/);
    await expect(first.schemaStore.getByID(conformanceSchema.id)).rejects.toThrow(/not open/);

    const reopened = new DatabaseSync(filename);
    const second = new SqliteConnector({ db: reopened });

    try {
      await expect(second.schemaStore.getByID(conformanceSchema.id)).resolves.toMatchObject({
        id: conformanceSchema.id,
        name: conformanceSchema.name,
      });
      await expect(second.redemptionStore.getRedemptionByID(record.id)).resolves.toEqual(record);
      await expect(second.redemptionStore.isRedeemed(record.id)).resolves.toBe(true);
    } finally {
      reopened.close();
    }
  });

  it("enforces single use across two connections to the same file", async () => {
    const filename = tempDatabasePath();
    const migrationConnection = new DatabaseSync(filename);
    databases.push(migrationConnection);
    migrate(migrationConnection);

    const first = new SqliteConnector({ filename });
    const second = new SqliteConnector({ filename });
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);

    try {
      const settled = await Promise.allSettled([
        first.redemptionStore.redeem(conformanceSchema, code, conformanceSecret),
        second.redemptionStore.redeem(conformanceSchema, code, conformanceSecret),
      ]);

      expect(settled.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      const failed = settled.find((outcome) => outcome.status === "rejected");
      expect(failed?.status === "rejected" ? failed.reason : null).toBeInstanceOf(
        AlreadyRedeemedError,
      );

      await expect(first.redemptionStore.listRedemptions()).resolves.toHaveLength(1);
      await expect(second.redemptionStore.listRedemptions()).resolves.toHaveLength(1);
    } finally {
      first.close();
      second.close();
    }
  });

  it("closes an owned database more than once without throwing", () => {
    const filename = tempDatabasePath();
    const migrationConnection = new DatabaseSync(filename);
    databases.push(migrationConnection);
    migrate(migrationConnection);

    const connector = new SqliteConnector({ filename });
    connector.close();
    expect(() => connector.close()).not.toThrow();
  });

  it("refuses to close a caller-owned database", async () => {
    const db = memoryDatabase();
    const connector = connectorFor(db);

    expect(() => connector.close()).toThrow(StoreError);
    expect(() => connector.close()).toThrow(/external/);

    await connector.schemaStore.registerSchema(conformanceSchemaDef);
    await expect(connector.schemaStore.getByID(conformanceSchema.id)).resolves.toMatchObject({
      id: conformanceSchema.id,
    });
  });
});

describe("SqliteConnector usage", () => {
  it("requires connection options", () => {
    expect(() => new (SqliteConnector as unknown as new () => unknown)()).toThrow(TypeError);
  });

  it.each([
    { label: "an empty options object", options: {} },
    { label: "an undefined filename", options: { filename: undefined } },
    { label: "an empty filename", options: { filename: "" } },
    { label: "a non-string filename", options: { filename: 42 } },
    { label: "a non-object db", options: { db: "not a database" } },
    { label: "a db without sqlite methods", options: { db: {} } },
  ])("rejects $label with TypeError", ({ options }) => {
    expect(() => new SqliteConnector(options as unknown as SqliteConnectorOptions)).toThrow(
      TypeError,
    );
  });

  it("rejects an owned in-memory filename with the { db } hint", () => {
    expect(() => new SqliteConnector({ filename: ":memory:" })).toThrow(TypeError);
    expect(() => new SqliteConnector({ filename: ":memory:" })).toThrow(
      /new DatabaseSync\(':memory:'\)/,
    );
    expect(() => new SqliteConnector({ filename: "file::memory:" })).toThrow(/in-memory/);
  });

  it("rejects a non-database passed to migrate", () => {
    expect(() => migrate({} as unknown as DatabaseSync)).toThrow(TypeError);
  });

  it("rejects both connection options at once", () => {
    const db = memoryDatabase();

    expect(
      () =>
        new SqliteConnector({
          filename: tempDatabasePath(),
          db,
        } as unknown as SqliteConnectorOptions),
    ).toThrow(/not both/);
  });
});

describe("sqlite constraint mapping", () => {
  it.each([
    {
      label: "a primary-key message without an errcode",
      makeError: () => new Error("PRIMARY KEY constraint failed: bytkey_redemptions.id"),
    },
    {
      label: "a unique message without an errcode",
      makeError: () => new Error("UNIQUE constraint failed: bytkey_redemptions.id"),
    },
    {
      label: "a lowercase unique message without an errcode",
      makeError: () => new Error("unique constraint failed: bytkey_redemptions.id"),
    },
  ])("maps $label to AlreadyRedeemedError", async ({ makeError }) => {
    const failure = makeError();
    const db = {
      prepare: () => ({
        run: () => {
          throw failure;
        },
      }),
    } as unknown as DatabaseSync;
    const store = new SqliteRedemptionStore(db);
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);

    const error: unknown = await store
      .redeem(conformanceSchema, code, conformanceSecret)
      .catch((reason: unknown) => reason);

    if (!(error instanceof AlreadyRedeemedError)) {
      throw new Error(`expected AlreadyRedeemedError, received ${String(error)}`);
    }

    expect(error.id).toBe(decode(conformanceSchema, code).id);
    expect(error.cause).toBe(failure);
  });
});

describe("sqlite busy mapping", () => {
  it.each(["database is locked", "database is busy", "database table is locked"])(
    "maps %s to StoreError",
    async (message) => {
      const failure = new Error(message);
      const db = {
        prepare: () => ({
          run: () => {
            throw failure;
          },
        }),
      } as unknown as DatabaseSync;
      const store = new SqliteRedemptionStore(db);
      const code = mint(conformanceSchema, conformanceData, conformanceSecret);

      const error: unknown = await store
        .redeem(conformanceSchema, code, conformanceSecret)
        .catch((reason: unknown) => reason);

      if (!(error instanceof StoreError)) {
        throw new Error(`expected StoreError, received ${String(error)}`);
      }

      expect(error.cause).toBe(failure);
      expect(error.message).toMatch(/locked/);
    },
  );
});
