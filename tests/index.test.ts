import { describe, expect, it } from "vitest";
import {
  AlreadyRedeemedError,
  BYTKEY_VERSION,
  InvalidCodeError,
  InvalidTagError,
  SchemaNotFoundError,
  StoreError,
} from "../src/index.ts";

describe("bytkey entrypoint", () => {
  it("imports without errors", () => {
    expect(BYTKEY_VERSION).toBe("0.0.1");
  });

  it("exports distinct malformed-code and failed-tag errors", () => {
    const codeError = new InvalidCodeError("malformed code");
    const tagError = new InvalidTagError("tag mismatch");

    expect(codeError).toBeInstanceOf(StoreError);
    expect(tagError).toBeInstanceOf(StoreError);
    expect(codeError).not.toBeInstanceOf(InvalidTagError);
    expect(tagError).not.toBeInstanceOf(InvalidCodeError);
    expect(codeError.name).toBe("InvalidCodeError");
    expect(tagError.name).toBe("InvalidTagError");
  });

  it("keeps the shared store errors on the entrypoint", () => {
    const missing = new SchemaNotFoundError("schema not found", { id: "schema-1" });
    const redeemed = new AlreadyRedeemedError("code already redeemed", "code-1");

    expect(missing).toBeInstanceOf(StoreError);
    expect(missing.lookup).toEqual({ id: "schema-1" });
    expect(redeemed).toBeInstanceOf(StoreError);
    expect(redeemed.id).toBe("code-1");
  });
});
