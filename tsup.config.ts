import { defineConfig } from "tsup";

type TsupConfig = ReturnType<typeof defineConfig>;

const config: TsupConfig = defineConfig({
  entry: ["src/index.ts", "src/connectors/in-memory.ts"],
  format: ["esm"],
  outDir: "dist",
  // tsup 9 DTS needs the TypeScript compiler API, which typescript@7 no longer
  // ships. package.json aliases `typescript` to @typescript/typescript6 for
  // this; `typescript-7` keeps TS 7 for tsc typecheck. See tsup#1408.
  dts: true,
  clean: true,
  sourcemap: true,
});

export default config;
