import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type SqliteConnector,
  type SqliteConnectorOptions,
  SqliteRedemptionStore,
  migrate,
  sqliteConnector,
  sqliteSchemaSQL,
} from "../src/connectors/sqlite.ts";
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
  return sqliteConnector({ db });
}

function tempDatabasePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "bytkey-sqlite-"));
  tempDirs.push(dir);
  return join(dir, "bytkey.db");
}

runStoreConformance("sqlite", () => connectorFor(memoryDatabase()));

describe("sqliteConnector extras", () => {
  it("round-trips optional extra metadata, including null", async () => {
    const connector = sqliteConnector<{ readonly note: string } | null>({
      db: memoryDatabase(),
    });
    const { redemptionStore } = connector;
    const extra = { note: "first redemption" };
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);
    const nullCode = mint(conformanceSchema, conformanceData, conformanceSecret);

    const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret, extra);
    expect(record.extra).toEqual(extra);
    expect(record.extra).not.toBe(extra);

    extra.note = "mutated after redeem";
    await expect(
      redemptionStore.getRedemption(record.id, conformanceSchema),
    ).resolves.toMatchObject({
      extra: { note: "first redemption" },
    });
    expect(record.extra).toEqual({ note: "first redemption" });

    const withNull = await redemptionStore.redeem(
      conformanceSchema,
      nullCode,
      conformanceSecret,
      null,
    );
    expect(withNull.extra).toBeNull();
    await expect(redemptionStore.getRedemptionByID(withNull.id)).resolves.toMatchObject({
      extra: null,
    });
  });

  it("omits extra from the record when it is not supplied", async () => {
    const { redemptionStore } = connectorFor(memoryDatabase());
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);

    const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret);

    expect(Object.hasOwn(record, "extra")).toBe(false);
    const stored = await redemptionStore.getRedemptionByID(record.id);
    expect(Object.hasOwn(stored ?? {}, "extra")).toBe(false);
  });

  it("rejects an unserializable extra with StoreError and writes nothing", async () => {
    const { redemptionStore } = connectorFor(memoryDatabase());
    const circular: { self?: unknown } = {};
    circular.self = circular;
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);
    const { id } = decode(conformanceSchema, code);

    await expect(
      redemptionStore.redeem(conformanceSchema, code, conformanceSecret, circular),
    ).rejects.toBeInstanceOf(StoreError);
    await expect(redemptionStore.isRedeemed(id)).resolves.toBe(false);
    await expect(redemptionStore.listRedemptions()).resolves.toHaveLength(0);
  });

  it("wraps corrupt stored JSON in StoreError", async () => {
    const db = memoryDatabase();
    const { schemaStore, redemptionStore } = connectorFor(db);

    // The name index rejects malformed definitions on write, so drop it to model
    // a row written by an external tool.
    db.exec("DROP INDEX schemas_definition_name");
    db.prepare("INSERT INTO schemas (id, definition) VALUES (?, ?)").run("broken", "{not json");
    await expect(schemaStore.getByID("broken")).rejects.toBeInstanceOf(StoreError);
    await expect(schemaStore.listSchemas()).rejects.toBeInstanceOf(StoreError);

    db.prepare(
      "INSERT INTO redemptions (id, schemaID, data, extra, redeemedAt) VALUES (?, ?, ?, ?, ?)",
    ).run("broken", conformanceSchema.id, "{not json", null, Date.now());
    await expect(redemptionStore.getRedemptionByID("broken")).rejects.toBeInstanceOf(StoreError);
  });
});

describe("sqlite migrations", () => {
  it("throws a helpful error when the tables are missing", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);

    expect(() => sqliteConnector({ db })).toThrow(StoreError);
    expect(() => sqliteConnector({ db })).toThrow(/migrate/);
    expect(() => sqliteConnector({ db })).toThrow(/new DatabaseSync\(':memory:'\)/);

    expect(db.prepare("SELECT 1 AS one").get()).toEqual({ one: 1 });
  });

  it("does not leave an owned connection open when tables are missing", () => {
    const filename = tempDatabasePath();

    expect(() => sqliteConnector({ filename })).toThrow(StoreError);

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

    expect(sqliteSchemaSQL()).toContain("CREATE TABLE IF NOT EXISTS schemas");
    expect(sqliteSchemaSQL()).toContain("CREATE TABLE IF NOT EXISTS redemptions");
    expect(sqliteSchemaSQL()).toContain("CREATE TABLE IF NOT EXISTS bytkey_migrations");

    db.exec(sqliteSchemaSQL());
    db.exec(sqliteSchemaSQL());

    const { schemaStore } = connectorFor(db);
    await schemaStore.registerSchema(conformanceSchemaDef);
    await expect(schemaStore.getByID(conformanceSchema.id)).resolves.toMatchObject({
      id: conformanceSchema.id,
    });
  });

  it("rejects a database from a newer schema version", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    migrate(db);
    db.exec("INSERT INTO bytkey_migrations (version, appliedAt) VALUES (2, 0)");

    expect(() => migrate(db)).toThrow(StoreError);
    expect(() => sqliteConnector({ db })).toThrow(/schema version 2/);
  });

  it("rejects tables whose schema version was not recorded and re-applies it", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    migrate(db);
    db.exec("DELETE FROM bytkey_migrations");

    expect(() => sqliteConnector({ db })).toThrow(/schema version/);

    migrate(db);
    expect(() => sqliteConnector({ db })).not.toThrow();
  });

  it("rejects a table shape left by an incompatible version", () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    db.exec(
      `CREATE TABLE schemas (id TEXT PRIMARY KEY, name TEXT NOT NULL, definition TEXT NOT NULL);
       CREATE TABLE redemptions (id TEXT PRIMARY KEY, schemaID TEXT NOT NULL, data TEXT NOT NULL, extra TEXT, redeemedAt INTEGER NOT NULL);`,
    );
    migrate(db);

    expect(() => sqliteConnector({ db })).toThrow(/columns do not match/);
  });
});

describe("sqlite connection lifecycle", () => {
  it("persists records across an owned close and an external reopen", async () => {
    const filename = tempDatabasePath();
    const migrationConnection = new DatabaseSync(filename);
    databases.push(migrationConnection);
    migrate(migrationConnection);

    const first = sqliteConnector({ filename });
    await first.schemaStore.registerSchema(conformanceSchemaDef);
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);
    const record = await first.redemptionStore.redeem(conformanceSchema, code, conformanceSecret);
    first.close();

    await expect(first.redemptionStore.isRedeemed(record.id)).rejects.toThrow(/not open/);
    await expect(first.schemaStore.getByID(conformanceSchema.id)).rejects.toThrow(/not open/);

    const reopened = new DatabaseSync(filename);
    const second = sqliteConnector({ db: reopened });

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

    const first = sqliteConnector({ filename });
    const second = sqliteConnector({ filename });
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

describe("sqliteConnector usage", () => {
  it("requires connection options", () => {
    expect(() => (sqliteConnector as unknown as () => unknown)()).toThrow(TypeError);
  });

  it.each([
    { label: "an empty options object", options: {} },
    { label: "an undefined filename", options: { filename: undefined } },
    { label: "an empty filename", options: { filename: "" } },
    { label: "a non-string filename", options: { filename: 42 } },
    { label: "a non-object db", options: { db: "not a database" } },
  ])("rejects $label with TypeError", ({ options }) => {
    expect(() => sqliteConnector(options as unknown as SqliteConnectorOptions)).toThrow(TypeError);
  });

  it("rejects both connection options at once", () => {
    const db = memoryDatabase();

    expect(() =>
      sqliteConnector({ filename: tempDatabasePath(), db } as unknown as SqliteConnectorOptions),
    ).toThrow(/not both/);
  });

  it("connects to an explicitly opened in-memory database", async () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    migrate(db);

    const { schemaStore } = connectorFor(db);
    await schemaStore.registerSchema(conformanceSchemaDef);
    await expect(schemaStore.getByID(conformanceSchema.id)).resolves.toMatchObject({
      id: conformanceSchema.id,
    });
  });
});

describe("sqlite list ordering", () => {
  it("breaks redeemedAt ties by id in both directions", async () => {
    const { redemptionStore } = connectorFor(memoryDatabase());
    const ids: Array<string> = [];

    vi.useFakeTimers({ toFake: ["Date"] });

    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

      for (let index = 0; index < 3; index += 1) {
        const code = mint(conformanceSchema, conformanceData, conformanceSecret);
        ids.push((await redemptionStore.redeem(conformanceSchema, code, conformanceSecret)).id);
      }
    } finally {
      vi.useRealTimers();
    }

    const ascending = (await redemptionStore.listRedemptions()).map((record) => record.id);
    const descending = (await redemptionStore.listRedemptions({ order: "desc" })).map(
      (record) => record.id,
    );

    expect(ascending).toEqual(ids.toSorted());
    expect(descending).toEqual(ids.toSorted().toReversed());
  });
});

describe("sqlite constraint mapping", () => {
  it.each([
    {
      label: "a string constraint code",
      makeError: () =>
        Object.assign(new Error("constraint failed"), {
          code: "ERR_SQLITE_CONSTRAINT_PRIMARYKEY",
        }),
    },
    {
      label: "a primary-key message without an errcode",
      makeError: () => new Error("PRIMARY KEY constraint failed: redemptions.id"),
    },
    {
      label: "a unique message without an errcode",
      makeError: () => new Error("UNIQUE constraint failed: redemptions.id"),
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
