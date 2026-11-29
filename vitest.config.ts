import { defineConfig, type ViteUserConfig } from "vitest/config";

const config: ViteUserConfig = defineConfig({
  test: {
    server: {
      deps: {
        // @mpact/mulsid@0.2.0 still emits extensionless ESM imports:
        // https://github.com/mitchs-pretty-awesome-computer-things/mulsid/issues/6
        inline: ["@mpact/mulsid"],
      },
    },
  },
});

export default config;
