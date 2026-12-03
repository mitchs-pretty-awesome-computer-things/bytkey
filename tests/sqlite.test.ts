import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  type SqliteConnector,
  migrate,
  sqliteConnector,
  sqliteSchemaSQL,
} from "../src/connectors/sqlite.ts";
import { AlreadyRedeemedError, mint, StoreError } from "../src/index.ts";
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

    extra.note = "mutated after redeem";
    await expect(
      redemptionStore.getRedemption(record.id, conformanceSchema),
    ).resolves.toMatchObject({
      extra: { note: "first redemption" },
    });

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

    expect(sqliteSchemaSQL).toContain("CREATE TABLE IF NOT EXISTS schemas");
    expect(sqliteSchemaSQL).toContain("CREATE TABLE IF NOT EXISTS redemptions");

    db.exec(sqliteSchemaSQL);

    const { schemaStore } = connectorFor(db);
    await schemaStore.registerSchema(conformanceSchemaDef);
    await expect(schemaStore.getByID(conformanceSchema.id)).resolves.toMatchObject({
      id: conformanceSchema.id,
    });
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
