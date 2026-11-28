# @mpact/bytkey

Enable code redemption without storing your codes in advance.

> **Status:** early setup. The public API is still being shaped; the current release is a
> configuration-only placeholder.

## Installation

### Node (NPM)

```sh
npm install @mpact/bytkey
```

### Bun (NPM)

```sh
bun add @mpact/bytkey
```

## Usage

```ts
import { BYTKEY_VERSION } from "@mpact/bytkey";

console.log(`bytkey ${BYTKEY_VERSION}`);
```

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
