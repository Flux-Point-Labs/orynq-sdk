import { afterEach, expect, it, vi } from "vitest";
import { FactGuard, MemoryRulingLog, RestrictionGuard, restrictionPolicyCommitment } from "../src/index.js";
import { mail, mandate, NOW, setup, task } from "./fixtures/facts.js";

afterEach(() => { vi.useRealTimers(); });

const guards = () => {
  const { guard, config, events } = setup();
  const policy = { mandateCommitment: guard.mandateCommitment, logId: "operations", harms: [] };
  const restrictions = { guard, policy, policyRef: restrictionPolicyCommitment(policy), rulings: new MemoryRulingLog(mandate.principalDid, policy.logId), onEvent: () => undefined };
  return { config, events, restrictions };
};

it("calls now on the host's own object", async () => {
  const host = { time: NOW, now(this: { time: bigint }) { return this.time; } };
  const { config, events, restrictions } = guards();
  await expect(new RestrictionGuard({ ...restrictions, ...host }).enforceAsync(mail, "lane", [])).resolves.toMatchObject({ held: false });
  await expect(new FactGuard({ ...config, ...host }).enforceAsync(mail, task)).resolves.toMatchObject({ allowed: true });
  expect(events[0]!.evaluatedAt).toBe(NOW.toString());
});

it.each([undefined, null])("uses the system clock in Unix seconds if now is %s", async now => {
  vi.useFakeTimers({ now: Number(NOW) * 1000 + 999, toFake: ["Date"] });
  const { config, events, restrictions } = guards();
  await expect(new RestrictionGuard({ ...restrictions, now } as never).enforceAsync(mail, "lane", [])).resolves.toMatchObject({ held: false });
  await expect(new FactGuard({ ...config, now } as never).enforceAsync(mail, task)).resolves.toMatchObject({ allowed: true });
  expect(events[0]!.evaluatedAt).toBe(NOW.toString());
});
