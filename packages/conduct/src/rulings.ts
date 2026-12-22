import {
  commitment, isSubset, readDigest, readEffect, readId, readScope, readTime,
  type RestrictionEffect, type RestrictionScope,
} from "./restriction-model.js";
import { snapshotList, snapshotRecord } from "./snapshot.js";

type Statement = { readonly statementId: string; readonly wordsDigest: string };
type Grant = Statement & {
  readonly restrictionId: string;
  readonly effect: RestrictionEffect;
  readonly scope: RestrictionScope;
  readonly notAfter: bigint;
} & ({ readonly kind: "grant" } | { readonly kind: "narrow"; readonly replaces: string });

/** Only the principal's authenticated channel may issue these statements. */
export type PrincipalRuling =
  | Grant
  | (Statement & { readonly kind: "lift"; readonly replaces: string })
  | (Statement & { readonly kind: "settle"; readonly scope: RestrictionScope });

/** The host supplies the authoritative head independently of any restored history. */
export interface RulingReader {
  read(): readonly PrincipalRuling[];
  currentHead(): string;
}

const invalid = "invalid principal ruling";
const common = ["kind", "statementId", "wordsDigest"];
const terms = ["restrictionId", "scope", "effect", "notAfter"];

function snapshot(source: unknown): PrincipalRuling {
  const row = snapshotRecord(source, common, invalid, [...terms, "replaces"]);
  const statement = { statementId: readId(row.statementId), wordsDigest: readDigest(row.wordsDigest) };
  switch (row.kind) {
    case "settle":
      snapshotRecord(row, [...common, "scope"], invalid);
      return Object.freeze({ ...statement, kind: row.kind, scope: readScope(row.scope) });
    case "lift":
      snapshotRecord(row, [...common, "replaces"], invalid);
      return Object.freeze({ ...statement, kind: row.kind, replaces: readId(row.replaces) });
    case "grant":
    case "narrow": {
      const grant = {
        ...statement, restrictionId: readId(row.restrictionId), effect: readEffect(row.effect),
        scope: readScope(row.scope), notAfter: readTime(row.notAfter),
      };
      if (row.kind === "narrow") return Object.freeze({ ...grant, kind: row.kind, replaces: readId(row.replaces) });
      snapshotRecord(row, [...common, ...terms], invalid);
      return Object.freeze({ ...grant, kind: row.kind });
    }
    default: throw new TypeError(invalid);
  }
}

class Rulings {
  head: string;
  readonly active = new Map<string, Grant>();
  readonly superseded = new Set<string>();
  readonly settled: RestrictionScope[] = [];
  private readonly seen = new Set<string>();
  private readonly inForce = new Set<string>();

  constructor(principalDid: string, logId: string) {
    this.head = commitment("orynq:conduct:rulings:v1", [readId(principalDid), readId(logId)]);
  }

  append(row: PrincipalRuling): void {
    if (this.seen.has(row.statementId)) throw new Error("duplicate principal statement");
    const data = "notAfter" in row ? { ...row, notAfter: row.notAfter.toString() } : row;
    const next = commitment("orynq:conduct:ruling:v1", [this.head, data]);
    if (row.kind === "lift" || row.kind === "narrow") {
      const prior = this.active.get(row.replaces);
      if (!prior) throw new Error("ruling must replace an active grant");
      if (row.kind === "narrow" && (row.restrictionId !== prior.restrictionId || row.effect !== prior.effect ||
          row.notAfter > prior.notAfter || !isSubset(row.scope, prior.scope))) {
        throw new Error("ruling exceeds the prior grant");
      }
      this.active.delete(row.replaces);
      this.inForce.delete(prior.restrictionId);
      this.superseded.add(row.replaces);
    } else if (row.kind === "grant" && this.inForce.has(row.restrictionId)) {
      throw new Error("restriction already has an active grant");
    }
    if (row.kind === "grant" || row.kind === "narrow") {
      this.active.set(row.statementId, row);
      this.inForce.add(row.restrictionId);
    }
    if (row.kind === "settle") this.settled.push(row.scope);
    this.seen.add(row.statementId);
    this.head = next;
  }
}

/** Replay every read. A stale or partial snapshot cannot supply an effective ruling. */
export function readRulings(reader: RulingReader, principalDid: string, logId: string): {
  readonly head: string;
  readonly active: ReadonlyMap<string, Grant>;
  readonly superseded: ReadonlySet<string>;
  readonly settled: readonly RestrictionScope[];
} {
  const state = new Rulings(principalDid, logId);
  for (const entry of snapshotList(reader.read(), invalid)) state.append(snapshot(entry));
  if (state.head !== reader.currentHead()) throw new Error("ruling history does not match the current head");
  const { head, active, superseded, settled } = state;
  return { head, active, superseded, settled };
}

/** Single-process reference store. Keep append access with the authenticated host. */
export class MemoryRulingLog implements RulingReader {
  readonly #entries: PrincipalRuling[] = [];
  readonly #state: Rulings;

  constructor(principalDid: string, logId: string) {
    this.#state = new Rulings(principalDid, logId);
  }

  append(ruling: PrincipalRuling): void {
    const entry = snapshot(ruling);
    this.#state.append(entry);
    this.#entries.push(entry);
  }

  read(): readonly PrincipalRuling[] { return Object.freeze([...this.#entries]); }
  currentHead(): string { return this.#state.head; }
}
