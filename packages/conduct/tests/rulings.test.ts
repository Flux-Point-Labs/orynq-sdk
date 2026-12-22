import { describe, expect, it } from "vitest";
import { MemoryRulingLog, readRulings, type PrincipalRuling } from "../src/index.js";

const principal = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const id = "production";
const one = { action: "egress", target: "builds", lane: "release" };
const two = { ...one, lane: "preview" };
const grant = {
  kind: "grant", statementId: "a", wordsDigest: "ab".repeat(32), restrictionId: "review",
  effect: "require-approval", scope: [one, two], notAfter: 100n,
} as const;
const narrow = {
  ...grant, kind: "narrow", statementId: "b", wordsDigest: "bc".repeat(32), replaces: "a", scope: [one],
} as const;
const lift = { kind: "lift", statementId: "c", wordsDigest: "cd".repeat(32), replaces: "b" } as const;
const settle = { kind: "settle", statementId: "d", wordsDigest: "de".repeat(32), scope: [one] } as const;

function log(...entries: PrincipalRuling[]) {
  const writer = new MemoryRulingLog(principal, id);
  for (const entry of entries) writer.append(entry);
  return writer;
}

describe("principal ruling history", () => {
  it("replays only the current grant, with retired statements and settled scopes retained", () => {
    const writer = log(grant, narrow);
    const reader = { read: () => writer.read(), currentHead: () => writer.currentHead() };
    const before = readRulings(reader, principal, id);
    expect(before.active.get("b")).toEqual(narrow);
    expect(before.active.has("a")).toBe(false);
    expect(before.superseded.has("a")).toBe(true);
    const snapshot = writer.read();
    writer.append(lift);
    writer.append(settle);
    const after = readRulings(reader, principal, id);
    expect(after.active.size).toBe(0);
    expect(after.superseded).toEqual(new Set(["a", "b"]));
    expect(after.settled).toEqual([[one]]);
    expect(after.head).toBe(writer.currentHead());
    expect(after.head).not.toBe(before.head);
    expect(snapshot).toHaveLength(2);
    expect(() => readRulings({ ...reader, read: () => snapshot }, principal, id)).toThrow();
  });

  it("commits to the exact words, principal, log, order and normalized scope", () => {
    const writer = log(grant, settle);
    expect(writer.currentHead()).toMatch(/^[0-9a-f]{64}$/);
    expect(log({ ...grant, scope: [two, one] }, settle).currentHead()).toBe(writer.currentHead());
    expect(log({ ...grant, wordsDigest: "00".repeat(32) }, settle).currentHead()).not.toBe(writer.currentHead());
    expect(log(settle, grant).currentHead()).not.toBe(writer.currentHead());
    expect(() => readRulings(writer, principal, "other")).toThrow();
    expect(() => readRulings(writer, "did:key:zOther", id)).toThrow();
    expect(() => readRulings({ read: () => [settle, grant], currentHead: () => writer.currentHead() }, principal, id)).toThrow();
  });

  it("keeps a private immutable copy of every ruling", () => {
    const subject = { ...one };
    const source = { ...grant, scope: [subject] };
    const writer = log(source);
    subject.lane = "changed";
    source.scope.pop();
    const entries = writer.read();
    expect(Object.isFrozen(entries)).toBe(true);
    expect(Object.isFrozen(entries[0])).toBe(true);
    const first = entries[0]!;
    if (first.kind !== "grant") throw Error("expected grant");
    expect(Object.isFrozen(first.scope)).toBe(true);
    expect(Object.isFrozen(first.scope[0])).toBe(true);
    expect(first.scope).toEqual([one]);
    expect(readRulings(writer, principal, id).active.get("a")).toEqual(first);
  });

  it("rejects conflicting or malformed appends without changing the head", () => {
    const writer = log(grant);
    const head = writer.currentHead();
    for (const invalid of [
      { ...grant, statementId: "new" }, { ...settle, statementId: "a" }, lift,
      { ...narrow, notAfter: 101n }, { ...narrow, effect: "delay" }, { ...narrow, restrictionId: "other" },
      { ...narrow, scope: [{ ...one, lane: "other" }] }, { ...narrow, wordsDigest: "bad" },
      { ...narrow, scope: [] }, { ...settle, extra: true }, { ...settle, kind: "unknown" },
    ]) {
      expect(() => writer.append(invalid as PrincipalRuling)).toThrow();
      expect(writer.currentHead()).toBe(head);
    }
    writer.append(narrow);
    writer.append(lift);
    expect(() => writer.append({ ...narrow, statementId: "next" })).toThrow();
    expect(() => writer.append({ ...lift, statementId: "next" })).toThrow();
    expect(() => writer.append(grant)).toThrow();
    expect(readRulings(writer, principal, id).active.size).toBe(0);
  });
});
