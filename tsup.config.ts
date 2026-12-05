import { cp, readdir } from "node:fs/promises";
import { join } from "node:path";
import { defineConfig } from "tsup";

type TsupConfig = ReturnType<typeof defineConfig>;

const CONNECTORS_DIR = "src/connectors";
const MIGRATIONS_DIR = "migrations";

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Copy each connector's migrations into `dist` beside its bundled entry.
 * Connectors without a migrations folder are skipped.
 */
async function copyMigrations(): Promise<void> {
  const entries = await readdir(CONNECTORS_DIR, { withFileTypes: true });
  const connectors = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted();

  for (const connector of connectors) {
    try {
      await cp(
        join(CONNECTORS_DIR, connector, MIGRATIONS_DIR),
        join("dist/connectors", connector, MIGRATIONS_DIR),
        { recursive: true },
      );
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
  }
}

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
  onSuccess: copyMigrations,
});

export default config;
