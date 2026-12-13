import { isBuiltin } from "node:module";
import { expect, it } from "vitest";

// Node 20 and builds with SQLite disabled must still collect the full storage-free guard suite.
if (isBuiltin("node:sqlite")) {
  await import("./sqlite-cases.js");
} else {
  it("loads the package root without the optional SQLite module", async () => {
    const { GUARD_LOG_GENESIS, MemoryGuardLog } = await import("../src/index.js");
    expect(new MemoryGuardLog().history()).toEqual({ events: [], head: GUARD_LOG_GENESIS });
  });
}
