# AGENTS.md

`@mpact/bytkey` enables code redemption without storing codes in advance.

- **Self-contained signed codes** — a code carries its own payload and signature, so the server can verify it without a lookup table.
- **Schema known in advance** — the decoded data shape comes from a registered schema, and its ID derives deterministically from the definition.
- **Store only on redeem** — the server persists a record when a code is redeemed (to prevent replay), not when it is issued.

## Source layout

- `src/index.ts` — public entrypoint and re-exports.
- `src/core.ts` — `mint` and `verify` for authenticated codes.
- `src/codec.ts` — `encode`, `decode`, and the code bit layout.
- `src/schema.ts` — schema field types and the `SchemaStore` contract.
- `src/redemption.ts` — redemption types and the `RedemptionStore` contract.
- `src/connector.ts` — connector bundle and store base classes.
- `src/errors.ts` — shared store and code error types.
- `src/util/` — shared helpers: schema ID generation and validation, the migration record type, and the timing floor.
- `src/connectors/<name>/connector.ts` — reference connector bundle and stores, one directory per backend.
- `src/connectors/<name>/migrations/*.sql` — ordered migrations for a SQL backend; the in-memory backend ships none.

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

## Code style

- **Capitalize `ID` in identifiers** — write `schemaID`, `getByID`. A standalone variable named `id` stays lowercase.
- **Array types** — prefer `Array<T>` and `ReadonlyArray<T>` over `T[]` and `readonly T[]`.
- **Discriminated union tags** — use `kind` rather than `type` for the runtime tag that identifies what kind of value something is.
