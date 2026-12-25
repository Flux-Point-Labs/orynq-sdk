import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { factPolicyCommitment, hexToBytes, type FactPolicy, type FactRule } from "../src/index.js";
import { mail, NOW, setup, task } from "./fixtures/facts.js";

interface Vectors {
  policies: { name: string; policy: { mandateCommitment: string; actions: { actionType: string; facts: (Omit<FactRule, "maxAgeSeconds"> & { maxAgeSeconds: string })[] }[] };
    canonical: string; commitment: string }[];
  event: { keyHex: string; recordMac: string; actionMac: string; values: { name: string; comparison: FactRule["comparison"]; value: string; mac: string }[] };
}
const vectors = JSON.parse(readFileSync(new URL("./fixtures/fact-policy-vectors.json", import.meta.url), "utf8")) as Vectors;

describe("fact known answers computed in Python", () => {
  it.each(vectors.policies)("policy: $name", ({ policy, canonical, commitment }) => {
    const parsed: FactPolicy = { ...policy, actions: policy.actions.map(action => ({
      ...action, facts: action.facts.map(fact => ({ ...fact, maxAgeSeconds: BigInt(fact.maxAgeSeconds) })),
    })) };
    expect(createHash("sha256").update(canonical).digest("hex")).toBe(commitment);
    expect(factPolicyCommitment(parsed)).toBe(commitment);
  });

  it("documents the first policy as its worked example", () => {
    const { canonical, commitment } = vectors.policies[0]!;
    const document = readFileSync(new URL("../docs/facts.md", import.meta.url), "utf8");
    expect(document).toContain(`\n${canonical}\n`);
    expect(document).toContain(`is \`${commitment}\``);
  });

  it("event: the keyed digests of the record, the action and each value", async () => {
    const { keyHex, recordMac, actionMac, values } = vectors.event;
    const typed = Object.fromEntries(values.map(({ name, comparison, value }) => [name, comparison === "integer" ? BigInt(value) : value]));
    const { host, events } = setup({
      digestKey: hexToBytes(keyHex), readFact: r => ({ ...r, value: typed[r.name]!, readAt: NOW }),
      facts: values.map(({ name, comparison }) => ({ name, comparison, source: "s", maxAgeSeconds: 0n, unknownBlocks: true })),
    });
    expect((await host.enforceAsync(mail, { ...task, values: typed })).allowed).toBe(true);
    expect(events).toMatchObject([{ recordMac, actionMac, facts: values.map(({ name, mac }) => ({ name, valueMac: mac, readMac: mac })) }]);
  });
});
