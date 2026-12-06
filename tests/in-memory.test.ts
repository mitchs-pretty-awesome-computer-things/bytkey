import { describe, expect, it } from "vitest";
import { InMemoryConnector } from "../src/connectors/in-memory/connector.ts";
import { mint } from "../src/index.ts";
import {
  conformanceData,
  conformanceSchema,
  conformanceSchemaDef,
  conformanceSecret,
  runStoreConformance,
} from "./store-conformance.ts";

/**
 * A function-valued extra payload, which structured cloning cannot copy.
 */
const uncloneableRun = (): number => 42;

runStoreConformance("in-memory", () => new InMemoryConnector());

describe("InMemoryRedemptionStore extras", () => {
  it("copies extra on write and read so caller mutation cannot corrupt the store", async () => {
    const { redemptionStore } = new InMemoryConnector<{ note: string }>();
    const extra = { note: "original" };
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);

    const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret, extra);

    extra.note = "mutated after redeem";

    expect(record.extra).not.toBe(extra);
    expect(record.extra).toEqual({ note: "original" });

    if (record.extra !== undefined) {
      record.extra.note = "mutated through the record";
    }

    const reread = await redemptionStore.getRedemption(record.id, conformanceSchema);
    expect(reread?.extra).toEqual({ note: "original" });
    await expect(redemptionStore.getRedemptionByID(record.id)).resolves.toMatchObject({
      extra: { note: "original" },
    });
  });

  it("shares extra payloads that cannot be cloned", async () => {
    const { redemptionStore } = new InMemoryConnector<{ readonly run: () => number }>();
    const extra = { run: uncloneableRun };
    const code = mint(conformanceSchema, conformanceData, conformanceSecret);

    const record = await redemptionStore.redeem(conformanceSchema, code, conformanceSecret, extra);

    expect(record.extra?.run()).toBe(42);

    const reread = await redemptionStore.getRedemptionByID(record.id);
    expect(reread?.extra).toBe(extra);
  });
});

describe("InMemoryConnector construction", () => {
  it("pre-registers schemas supplied in options", async () => {
    const { schemaStore } = new InMemoryConnector({ schemas: [conformanceSchemaDef] });

    const schema = await schemaStore.getByID(conformanceSchema.id);
    expect(schema).not.toBeNull();
    expect(schema?.name).toBe(conformanceSchema.name);
  });
});
