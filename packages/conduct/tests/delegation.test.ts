import { expect, it } from "vitest";
import { DelegationGate, type DelegationView, type DelegationUse, type DelegatedGrant } from "../src/index.js";

const root: DelegatedGrant = {
  id: "all", parent: null, issuer: "owner", subject: "scheduler", tenant: "team", taskId: "assignment",
  purpose: "summary", audience: "model.example", operations: ["context", "prepare"], fields: ["title", "id"],
  notBefore: 1n, notAfter: 100n, maxUses: 2n, used: 0n, revoked: false,
};
const child = { ...root, id: "child", parent: "all", issuer: "scheduler", subject: "agent",
  operations: ["context"], fields: ["title"], notAfter: 80n, maxUses: 1n };
const request: DelegationUse = {
  tenant: "team", taskId: "assignment", purpose: "summary", audience: "model.example",
  operation: "context", fields: ["title"], grantId: "child",
};

function fixture() {
  let time = 30n;
  const state = {
    view: { principal: "owner", actor: "agent", generation: "1", route: "enforced", stop: null, chain: [root, child] } as DelegationView,
    record: { title: "Sample", private: "hidden" },
    available: true, reservations: 0, current: true,
  };
  function session() {
    return new DelegationGate({
      now: () => time, read: () => state.available ? state.view : null,
      readField: name => state.record[name as keyof typeof state.record],
      reserve: claim => {
        if (!state.current || claim.generation !== state.view.generation) return false;
        expect(claim.counters).toEqual(state.view.chain.map(g => ({ id: g.id, used: g.used, maxUses: g.maxUses })));
        expect(claim.tenant).toBe("team");
        expect(claim.notAfter).toBe(80n);
        state.view = { ...state.view, chain: state.view.chain.map(g => ({ ...g, used: g.used + 1n })) };
        state.reservations++;
        return true;
      },
    });
  }
  function select(...chain: DelegatedGrant[]) { state.view = { ...state.view, chain }; }
  return { state, session, select, tick: (t: bigint) => { time = t; } };
}

it("exposes only scoped scalar fields to the designated model", () => {
  const { state, session } = fixture();
  const result = session().use(request);
  expect(result).toMatchObject({ status: "reserved", generation: "1", values: { title: "Sample" } });
  expect(JSON.stringify(result, (_, v) => typeof v === "bigint" ? String(v) : v)).not.toContain("hidden");
  expect(state.reservations).toBe(1);
});

it("carries each ancestor's limit across sessions and siblings", () => {
  const { state, session, select } = fixture();
  expect(session().use(request).status).toBe("reserved");
  expect(session().use(request).status).toBe("exhausted");
  select(state.view.chain[0]!, { ...child, id: "other" });
  expect(session().use({ ...request, grantId: "other" }).status).toBe("reserved");
  select(state.view.chain[0]!, { ...child, id: "third" });
  expect(session().use({ ...request, grantId: "third" }).status).toBe("exhausted");
  expect(state.reservations).toBe(2);
});

it("stops a queued child on withdrawal and preserves unrelated work", () => {
  const { state, session, select } = fixture();
  const queued = session();
  select({ ...root, revoked: true }, child);
  expect(queued.use(request).status).toBe("stopped");
  select({ ...root, id: "alternate" }, { ...child, id: "second", parent: "alternate" });
  expect(session().use({ ...request, grantId: "second" }).status).toBe("reserved");
  expect(state.reservations).toBe(1);
});

it.each(["task", "integration", "global"] as const)("honors the %s stop at use", stop => {
  const { state, session } = fixture();
  const gate = session();
  state.view = { ...state.view, stop };
  expect(gate.use(request)).toMatchObject({ status: "stopped", stop, generation: "1", checkedAt: 30n });
  expect(state.reservations).toBe(0);
});

it("requires the principal, actual workload and a narrower chain", () => {
  for (const change of [
    { parent: null }, { parent: "elsewhere" }, { issuer: "other" }, { subject: "other" }, { id: root.id },
    { notBefore: 0n }, { notAfter: 101n }, { maxUses: 3n }, { fields: ["title", "private"] },
    { operations: ["context", "publish"] }, { tenant: "other" }, { taskId: "other" }, { audience: "other" }, { purpose: "other" },
  ]) {
    const { session, select, state } = fixture();
    select(root, { ...child, ...change });
    expect(session().use(request).status).toBe("denied");
    expect(state.reservations).toBe(0);
  }
  const { session, select, state } = fixture();
  select({ ...root, issuer: "other" }, child);
  expect(session().use(request).status).toBe("denied");
  select(root, { ...child, subject: "owner" });
  state.view = { ...state.view, actor: "owner" };
  expect(session().use(request).status).toBe("denied");
});

it("checks the complete requested scope before releasing any data", () => {
  const { state, session } = fixture();
  for (const change of [{ fields: ["private"] }, { operation: "prepare" }, { tenant: "b" }, { audience: "other" },
    { purpose: "more" }, { taskId: "other" }, { grantId: "other" }]) {
    expect(session().use({ ...request, ...change }).status).toBe("denied");
  }
  expect(state.reservations).toBe(0);
});

it("distinguishes missing authority and uncovered routes from enforceable ones", () => {
  const { state, session } = fixture();
  state.available = false;
  expect(session().use(request).status).toBe("indeterminate");
  state.available = true;
  for (const route of ["unknown", "observed"] as const) {
    state.view = { ...state.view, route };
    expect(session().use(request).status).toBe("uncovered");
  }
  state.view = { ...state.view, route: "enforced" };
  state.current = false;
  expect(session().use(request).status).toBe("indeterminate");
  expect(state.reservations).toBe(0);
});

it("refuses expired authority, missing fields and untyped state", () => {
  const { state, session, tick, select } = fixture();
  tick(0n);
  expect(session().use(request).status).toBe("expired");
  tick(80n);
  expect(session().use(request).status).toBe("expired");
  tick(50n);
  select(root, { ...child, used: -1n });
  expect(session().use(request).status).toBe("indeterminate");
  select(root, child);
  state.record.title = undefined as never;
  expect(session().use(request).status).toBe("indeterminate");
  expect(state.reservations).toBe(0);
});

it("returns no model input when the generation changes during selection", () => {
  const { state } = fixture();
  const gate = new DelegationGate({
    now: () => 35n, read: () => state.view,
    readField: () => {
      state.view = { ...state.view, generation: "2", stop: "task" };
      return "withheld";
    },
    reserve: c => c.generation === state.view.generation && state.view.stop === null,
  });
  expect(gate.use(request)).toEqual({ status: "indeterminate" });
});

it("checks time again before a reservation and never returns a pending reservation", () => {
  const { state } = fixture();
  let time = 30n;
  const host = {
    now: () => time, read: () => state.view, readField: () => { time = 80n; return "value"; },
    reserve: () => { state.reservations++; return true; },
  };
  expect(new DelegationGate(host).use(request).status).toBe("expired");
  expect(state.reservations).toBe(0);
  const gate = new DelegationGate({ ...host, now: () => 30n, reserve: () => Promise.resolve(true) as never });
  expect(gate.use(request)).toEqual({ status: "indeterminate" });
});

it("accepts a service adapter with instance methods and a private clock", () => {
  const { state } = fixture();
  class Service {
    #at = 33n;
    now() { return this.#at; }
    read() { return this.now() ? state.view : null; }
    readField() { return String(this.now()); }
    reserve() { return this.now() === 33n; }
  }
  expect(new DelegationGate(new Service()).use(request)).toMatchObject({ status: "reserved", values: { title: "33" } });
});
