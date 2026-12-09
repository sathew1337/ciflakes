import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: ["src/cli.ts"],
    format: ["esm"],
    target: "node22",
    platform: "node",
    clean: true,
    banner: { js: "#!/usr/bin/env node" },
  },
  {
    // The Action runs this one file straight from the repository, so it is
    // committed and holds every dependency.
    entry: { index: "src/action-main.ts" },
    outDir: "action",
    format: ["esm"],
    target: "node24",
    platform: "node",
    clean: true,
    noExternal: [/.*/],
  },
]);
