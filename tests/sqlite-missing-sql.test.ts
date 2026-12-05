import { describe, expect, it, vi } from "vitest";

/**
 * Simulate a package layout whose migration SQL is missing.
 *
 * Only the shipped migration is hidden; every other file read is real, so the
 * test runner keeps working.
 */
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();

  return {
    ...actual,
    readFileSync: (path: Parameters<typeof actual.readFileSync>[0], options?: unknown): unknown => {
      if (String(path).endsWith("0001_init.sql")) {
        throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
      }

      return actual.readFileSync(path, options as never);
    },
  };
});

const { DatabaseSync } = await import("node:sqlite");
const { migrate, sqliteSchemaSQL } = await import("../src/connectors/sqlite/connector.ts");
const { StoreError } = await import("../src/index.ts");

describe("missing migration SQL", () => {
  it("still imports and reports the missing file from migrate", () => {
    const db = new DatabaseSync(":memory:");

    try {
      expect(() => sqliteSchemaSQL()).toThrow(StoreError);
      expect(() => migrate(db)).toThrow(StoreError);
    } finally {
      db.close();
    }
  });
});
