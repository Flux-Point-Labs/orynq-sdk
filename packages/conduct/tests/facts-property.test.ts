import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { factPolicyCommitment, type FactRead, type FactRule } from "../src/index.js";
import { mail, NOW, setup, task } from "./fixtures/facts.js";

const text = fc.oneof(fc.string({ unit: "binary" }), fc.constantFrom("Anna", "anna", "Anna ", "\u0410nna", "Rene\u0301", "Ren\u00e9", "", " ", "\ud800"));
const usable = (value: string) => value.trim() !== "" && value.isWellFormed();

describe("fact check properties", () => {
  it("matches two texts exactly when they are the same usable string", async () => {
    await fc.assert(fc.asyncProperty(text, text, fc.boolean(), async (value, other, same) => {
      const truth = same ? value : other;
      const { host } = setup({
        facts: [{ name: "x", source: "s", comparison: "text", maxAgeSeconds: 60n, unknownBlocks: true }],
        readFact: r => ({ ...r, value: truth, readAt: NOW }),
      });
      const { facts: [fact], allowed } = await host.enforceAsync(mail, { ...task, values: { x: value } });
      expect(fact!.status).toBe(!usable(value) || !usable(truth) ? "unknown" : value === truth ? "match" : "mismatch");
      expect(allowed).toBe(fact!.status === "match");
    }), { numRuns: 300 });
  });

  const faults = {
    none: r => r, missing: () => undefined, source: r => ({ ...r, source: "other" }), name: r => ({ ...r, name: "other" }),
    record: r => ({ ...r, recordId: "other" }), stale: r => ({ ...r, readAt: NOW - 61n }), future: r => ({ ...r, readAt: NOW + 1n }),
    malformed: r => ({ ...r, value: 7 as never }), throwing: () => { throw new Error("offline"); },
  } satisfies Record<string, (read: FactRead) => FactRead | undefined>;

  it("allows an action exactly when every value is given, nothing differs and every blocking fact matches", async () => {
    const fact = fc.record({ equal: fc.boolean(), given: fc.boolean(), unknownBlocks: fc.boolean(), fault: fc.constantFrom(...Object.keys(faults) as (keyof typeof faults)[]) });
    await fc.assert(fc.asyncProperty(fc.array(fact, { minLength: 1, maxLength: 5 }), async cases => {
      const facts = cases.map(({ unknownBlocks }, i): FactRule => ({ name: `f${i}`, source: "s", comparison: "text", maxAgeSeconds: 60n, unknownBlocks }));
      const { host, log } = setup({ facts, readFact: r => faults[cases[Number(r.name.slice(1))]!.fault]({ ...r, value: "right", readAt: NOW }) });
      const values = Object.fromEntries(cases.flatMap(({ equal, given }, i) => given ? [[`f${i}`, equal ? "right" : "wrong"]] : []));
      const result = await host.enforceAsync(mail, { ...task, values });
      const expected = cases.map(c => !c.given || c.fault !== "none" ? "unknown" : c.equal ? "match" : "mismatch");
      expect(result.facts.map(f => f.status)).toEqual(expected);
      expect(result.allowed).toBe(expected.every((status, i) => status === "match" || (status === "unknown" && cases[i]!.given && !cases[i]!.unknownBlocks)));
      expect(log.history().events).toHaveLength(result.allowed ? 1 : 0);
    }), { numRuns: 300 });
  });

  it("lets sources that wait or block age a match, never a mismatch that a fresh read showed", async () => {
    const source = fc.record({ equal: fc.boolean(), unknownBlocks: fc.boolean(), delay: fc.bigInt({ min: 0n, max: 80n }), age: fc.bigInt({ min: 0n, max: 80n }) });
    await fc.assert(fc.asyncProperty(fc.array(source, { minLength: 1, maxLength: 5 }), fc.boolean(), async (sources, blocking) => {
      let at = NOW;
      let previous: Promise<unknown> = Promise.resolve();
      const facts = sources.map(({ unknownBlocks }, i): FactRule => ({ name: `f${i}`, source: "s", comparison: "text", maxAgeSeconds: 60n, unknownBlocks }));
      const { host } = setup({ facts, now: () => at, readFact: r => {
        const { delay, age } = sources[Number(r.name.slice(1))]!;
        const work = () => { at += delay; return { ...r, value: "right", readAt: at - age }; };
        if (blocking) return work();
        const answer = previous.then(work);
        previous = answer.then(() => new Promise(resolve => { setImmediate(resolve); }));
        return answer;
      } });
      const result = await host.enforceAsync(mail, { ...task, values: Object.fromEntries(sources.map(({ equal }, i) => [`f${i}`, equal ? "right" : "wrong"])) });
      const expected = sources.map(({ equal, age }, i) => {
        const waited = sources.slice(i + 1).reduce((sum, later) => sum + later.delay, 0n);
        return !equal && age <= 60n ? "mismatch" : equal && age + waited <= 60n ? "match" : "unknown";
      });
      expect(result.facts.map(f => f.status)).toEqual(expected);
      expect(result.allowed).toBe(expected.every((status, i) => status === "match" || (status === "unknown" && !sources[i]!.unknownBlocks)));
    }), { numRuns: 200 });
  });

  it("commits a policy independent of the order of its action types and facts", () => {
    const id = fc.string({ minLength: 1 }).filter(usable);
    const rule: fc.Arbitrary<FactRule> = fc.record({
      name: id, source: id, comparison: fc.constantFrom("text", "date", "integer", "digest"),
      maxAgeSeconds: fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }), unknownBlocks: fc.boolean(),
    });
    const action = fc.record({ actionType: id, facts: fc.uniqueArray(rule, { minLength: 1, maxLength: 5, selector: r => r.name }) });
    fc.assert(fc.property(fc.uniqueArray(action, { minLength: 1, maxLength: 4, selector: a => a.actionType }), actions => {
      const mandateCommitment = "a".repeat(64);
      const reversed = actions.map(a => ({ ...a, facts: [...a.facts].reverse() })).reverse();
      expect(factPolicyCommitment({ mandateCommitment, actions: reversed })).toBe(factPolicyCommitment({ mandateCommitment, actions }));
    }));
  });
});
