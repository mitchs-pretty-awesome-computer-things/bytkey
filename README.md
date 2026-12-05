# @mpact/bytkey

Issue and redeem signed codes without storing them in advance.

A code carries its own payload and authentication tag, so the server can verify it without a lookup table. The decoded shape comes from a registered schema whose ID derives from the definition. A redemption record is written only when a code is redeemed, which prevents replay.

> Pre-1.0: the API may change between minor releases.

## Installation

Requires Node.js 22.13 or newer. Bun works too.

```sh
# Node
npm install @mpact/bytkey

# Bun
bun add @mpact/bytkey
```

## Example

```ts
import { decode, mint, verify, type SchemaDef } from "@mpact/bytkey";
import { inMemoryConnector } from "@mpact/bytkey/in-memory";

const schema = {
  name: "gift-card",
  fields: [
    { name: "amount", kind: "int", bits: 16 },
    { name: "tier", kind: "enum", values: ["bronze", "silver", "gold"] },
    { name: "giftWrap", kind: "bool" },
  ],
} as const satisfies SchemaDef;

// A secret is a Uint8Array or a UTF-8 string. Use at least 32 random bytes.
const secret = process.env.BYTKEY_SECRET;
if (!secret) {
  throw new Error("Set BYTKEY_SECRET");
}

// Registers the schema and keeps redemption records in this process.
const connector = await inMemoryConnector({ schemas: [schema] });

// Mint a signed code. Nothing is stored yet.
const code = mint(schema, { amount: 4200, tier: "gold", giftWrap: true }, secret);

// Decode without checking the tag. Treat the result as a preview, not proof.
const preview = decode(schema, code);

// Check the tag before trusting the data.
const verified = await verify(schema, code, secret);

// Verify, store the record, and reject a second redemption of the same code.
// redeem verifies again; the verify above is only an early-check demo.
const record = await connector.redemptionStore.redeem(schema, code, secret);

console.log({ code, preview, verified, record });
```

`verify` and `redeem` accept an optional `minDelayMs` timing floor; see `VerifyOptions` and `RedeemOptions`.

## Migrations

`sqliteConnector` requires a migrated database. Migrations are explicit: the connector never runs DDL.

```ts
import { DatabaseSync } from "node:sqlite";
import { migrate, sqliteConnector } from "@mpact/bytkey/sqlite";

const db = new DatabaseSync("bytkey.db");
migrate(db);

const connector = sqliteConnector({ db });
```

## Code format

A code is one base62 string with three regions:

| Region  | Bits       | Purpose                                                      |
| ------- | ---------- | ------------------------------------------------------------ |
| ID      | 60         | A fresh MULSID per mint. Identifies the redemption record.   |
| Payload | Per schema | Field values packed in canonical field order.                |
| Tag     | 64         | Authentication tag over the schema ID, code ID, and payload. |

The alphabet is MULSID's base62 order, `0-9A-Za-z`. The encoder emits no separators; the decoder ignores dashes and whitespace.

## Secrets

A secret is a `Uint8Array` or a UTF-8 string. Use at least 32 random bytes. Minting, verifying, and redeeming must use the same secret.

## Schema lifecycle

A schema ID derives from its definition, so changing the name, fields, or enum values produces a new ID. Codes minted under one schema do not verify under another, even with the same field shape. Keep a schema definition available while codes minted under it may still be decoded, verified, or redeemed.

## Schema rules

Entry points that accept a raw schema definition reject an invalid definition with `StoreError`:

- `name` is non-blank.
- There is at least one field.
- Field names are unique and match `[A-Za-z_][A-Za-z0-9_]*`.
- `int` fields use an integer bit width from 1 to 32.
- Fields carry no metadata beyond their kind's keys: `bits` for `int`, `values` for `enum`, and nothing extra for `bool`.
- `enum` fields list at least two unique, non-blank string values.
- The total payload is at most 256 bits. `int` contributes its width, `bool` contributes 1, and `enum` contributes `ceil(log2(valueCount))`.

Field order does not matter: definitions are ordered by field name before the schema ID is computed and before values are packed.

## Development

[Bun](https://bun.sh) is the primary runtime for local development.

```sh
bun install
bun run lint
bun run fmt:check
bun run typecheck
bun run test
bun run build
```

## Documentation & support

- [Issue tracker](https://github.com/mitchs-pretty-awesome-computer-things/bytkey/issues)
- [License](./LICENSE)
