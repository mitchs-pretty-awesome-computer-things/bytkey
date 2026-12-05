import { cp } from "node:fs/promises";
import { defineConfig } from "tsup";

type TsupConfig = ReturnType<typeof defineConfig>;

/**
 * Connectors that ship migration SQL. Each one keeps its migrations in
 * `src/connectors/<name>/migrations`.
 */
const CONNECTORS_WITH_MIGRATIONS: ReadonlyArray<string> = ["sqlite"];

const config: TsupConfig = defineConfig({
  // Each connector is a folder with a `connector.ts` entry, so a new connector
  // ships without editing this list; package.json `exports` cannot glob, so add
  // one flat `./name` per connector.
  entry: [
    "src/index.ts",
    "src/connectors/*/connector.ts",
    "!src/connectors/**/*.test.ts",
    "!src/connectors/**/*.spec.ts",
  ],
  format: ["esm"],
  outDir: "dist",
  // tsup 9 DTS needs the TypeScript compiler API, which typescript@7 no longer
  // ships. package.json aliases `typescript` to @typescript/typescript6 for
  // this; `typescript-7` keeps TS 7 for tsc typecheck. See tsup#1408.
  dts: true,
  clean: true,
  sourcemap: true,
  // Keep `node:` prefixes: esbuild leaves bare `sqlite` untouched, so stripping
  // the prefix would turn `node:sqlite` into a package import at runtime.
  removeNodeProtocol: false,
  // Ship each connector's migration SQL at the path the bundled code resolves
  // relative to its own module URL. publicDir can only copy to the outDir root.
  onSuccess: async () => {
    for (const connector of CONNECTORS_WITH_MIGRATIONS) {
      await cp(
        `src/connectors/${connector}/migrations`,
        `dist/connectors/${connector}/migrations`,
        {
          recursive: true,
        },
      );
    }
  },
});

export default config;
