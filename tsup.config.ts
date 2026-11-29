import { defineConfig } from "tsup";

type TsupConfig = ReturnType<typeof defineConfig>;

const config: TsupConfig = defineConfig({
  // Globbed (top-level *.ts only) so a new connector ships without editing this
  // list; package.json `exports` cannot glob, so add one flat `./name` per connector.
  entry: [
    "src/index.ts",
    "src/connectors/*.ts",
    "!src/connectors/*.test.ts",
    "!src/connectors/*.spec.ts",
  ],
  format: ["esm"],
  outDir: "dist",
  // tsup 9 DTS needs the TypeScript compiler API, which typescript@7 no longer
  // ships. package.json aliases `typescript` to @typescript/typescript6 for
  // this; `typescript-7` keeps TS 7 for tsc typecheck. See tsup#1408.
  dts: true,
  clean: true,
  sourcemap: true,
  // Vendored only until upstream mulsid#6 ships Node-compatible ESM: its
  // extensionless dist fails with ERR_MODULE_NOT_FOUND under native Node.
  // Removal is tracked in a bytkey follow-up issue.
  noExternal: ["@mpact/mulsid"],
});

export default config;
