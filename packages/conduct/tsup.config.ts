import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/finder.ts", "src/operations.ts"],
  removeNodeProtocol: false,
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
  target: "es2022",
  external: ["@fluxpointstudios/orynq-sdk-process-trace"],
});
