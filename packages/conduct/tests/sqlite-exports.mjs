// Run against the built package. Source imports cannot detect duplicate classes in separate bundles.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const name = "@fluxpointstudios/orynq-sdk-conduct";
const { cborHex } = require("./fixtures/mandate-vectors.json").valid[1];

for (const [format, load] of [["ESM", specifier => import(specifier)], ["CommonJS", require]]) {
  test(`${format} loads the package root without requiring SQLite`, async () => {
    const { MandateGuard } = await load(name);
    assert.equal(typeof MandateGuard, "function");
  });

  if (isBuiltin("node:sqlite")) {
    test(`${format} restores the package root guard and reports its errors`, async t => {
      const { MandateGuard, GuardConfigError, buildAllowlistRoot, decodeMandate, hexToBytes } = await load(name);
      const { SqliteGuardLog } = await load(`${name}/sqlite`);
      const dir = mkdtempSync(join(tmpdir(), "conduct-exports-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const log = new SqliteGuardLog(join(dir, "guard.db"));
      try {
        const counterpartyAllowlist = ["supplier"];
        const mandate = { ...decodeMandate(hexToBytes(cborHex)), counterpartyAllowlistRoot: buildAllowlistRoot(counterpartyAllowlist) };
        assert.ok(log.restore({ mandate, counterpartyAllowlist }) instanceof MandateGuard);
        assert.throws(() => log.restore({ mandate, counterpartyAllowlist: [] }), GuardConfigError);
      } finally {
        log.close();
      }
    });
  }
}
