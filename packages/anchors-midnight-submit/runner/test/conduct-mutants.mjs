// Run from anchors-midnight-submit with Node. Each variant gets the same synthetic controller suite.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const controller = "runner/conduct-jobs.ts";
const job = "src/conduct-job.ts";
const suites = ["runner/test/conduct-jobs.test.ts", "runner/test/conduct-standing.test.ts"];
const variants = [
  ["control"],
  ["terminal_retried", job, "if (rejected ||", "if (false ||"],
  ["submit_verified", controller, "    const receipt = await recoverJournalledReceipt", '    if (job.dispatched) { job.state = "verified"; return; }\n    const receipt = await recoverJournalledReceipt'],
  ["empty_hash", controller, "      if (!hash(proof.txHash)", "      if (!proof.txHash) proof.txHash = finalTransaction(bytes).transactionHash();\n      if (!hash(proof.txHash)"],
  ["uncapped_backoff", job, "Math.min(8000, 1000 *", "(1000 *"],
  ["verify_twice", controller, "NOT IN ('verified','failed-terminal')", "NOT IN ('failed-terminal')"],
  ["charge_warmup", controller, "const { chainTime } = await session.ready();", "const chainTime = 0;"],
  ["forget_dispatch", controller, "if (priorDispatch &&", "if (false &&"],
  ["starve_retry", controller, "nextAttempt: clock() };", "nextAttempt: 0 };"],
  ["no_supervision", controller, "++consecutiveErrors >= 3", "false"],
  ["duplicate_queued", controller, ".changes === 1", ".changes >= 0"],
  ["no_failure_reason", job, 'job.failure = rejected ? "refused" : "attempts-exhausted";', ""],
  ["stop_receipt_polling", job, '!dispatched && job.attempts >= 6 && job.reason === "proof"', "job.attempts >= 6"],
  ["charge_node_check", controller, '    job.reason = "node-identity";\n    await', '    job.attempts++; job.reason = "node-identity";\n    await'],
  ["prepared_retry", controller, 'if (job.dispatched) job.attempts++;', 'job.attempts++;'],
  ["hold_diagnostic", controller, 'job.reason = "validation";', 'job.reason = "journal";'],
  ["queue_sync", controller, 'PRAGMA synchronous=EXTRA', 'PRAGMA synchronous=FULL'],
  ["retry_refusal", controller, 'row.failure !== "attempts-exhausted" ||', ''],
];

const root = mkdtempSync(join(tmpdir(), "orynq-conduct-check-"));
try {
  for (const dir of ["src", "runner", "runner/test"]) mkdirSync(join(root, dir));
  for (const file of ["node_modules", "src/broadcast.ts", "src/submission.ts", "src/keys.ts", "src/preflight.ts", "src/receipt-recovery.ts", "runner/standing-service.ts", "test"]) {
    symlinkSync(resolve(file), join(root, file));
  }
  let count;
  for (const [name, target, before, after] of variants) {
    for (const path of [controller, job, "runner/test/conduct-fixture.ts", ...suites]) {
      let text = readFileSync(path, "utf8");
      if (path === target) {
        assert.equal(text.split(before).length, 2, name);
        text = text.replace(before, () => after);
      }
      writeFileSync(join(root, path), text);
    }
    const report = join(root, name + ".json");
    const run = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", resolve("vitest.config.ts"), "--root", root, ...suites, "--reporter=json", "--outputFile=" + report], { timeout: 180000 });
    assert(!run.error && !run.signal, name);
    const result = JSON.parse(readFileSync(report, "utf8"));
    const cases = result.testResults.flatMap(t => t.assertionResults);
    assert.equal(result.numPendingTests, 0);
    if (name === "control") {
      assert.equal(run.status, 0);
      assert(cases.length >= 55);
      count = cases.length;
    } else {
      assert.equal(cases.length, count);
      assert.equal(run.status, 1, name);
      assert(cases.some(c => c.failureMessages.some(m => m.includes("AssertionError") || m.includes("@vitest/expect"))), name);
    }
    console.log(name, result.numPassedTests, "passed", result.numFailedTests, "failed");
  }
} finally { rmSync(root, { recursive: true, force: true }); }
