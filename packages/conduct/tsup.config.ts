import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/sqlite.ts"],
  removeNodeProtocol: false,
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: true,
  // Share the guard and its error classes between the root and ./sqlite in each format.
  splitting: true,
  target: "es2022",
  external: ["@fluxpointstudios/orynq-sdk-process-trace"],
});
