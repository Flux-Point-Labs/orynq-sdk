import { createHash } from "node:crypto";
import { readId } from "./restriction-model.js";
import { snapshotList, snapshotRecord } from "./snapshot.js";

export interface AccessPlan {
  readonly tenant: string;
  readonly workflow: string;
  readonly obligation: string;
  readonly action: string;
  readonly revision: string;
  readonly ticket: string;
  readonly user: string;
  readonly group: string;
  readonly environment: "staging";
  readonly starts: number;
  readonly expires: number;
}

export interface AccessReading {
  readonly tenant: string;
  readonly user: string;
  readonly group: string;
  readonly environment: "staging";
  readonly at: number;
  readonly present: boolean;
  /** A negative result is meaningful only for an exhaustive check of this membership. */
  readonly complete: boolean;
}

export interface AccessFinding {
  readonly grant: "observed" | "unknown";
  readonly removal: "not-due" | "absent" | "overdue" | "unknown";
  readonly firstPresent: number | null;
  readonly firstOverdue: number | null;
  readonly lastAbsentAfterExpiry: number | null;
  readonly asOf: number;
}

const invalid = "invalid staging membership evidence";

function time(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new TypeError(invalid);
  return value;
}

function id(value: unknown): string {
  const text = readId(value, invalid);
  if (text.includes("\0")) throw new TypeError(invalid);
  return text;
}

function plan(value: AccessPlan): AccessPlan {
  const p = snapshotRecord(value, ["tenant", "workflow", "obligation", "action", "revision", "ticket",
    "user", "group", "environment", "starts", "expires"], invalid);
  const starts = time(p.starts);
  const expires = time(p.expires);
  if (p.environment !== "staging" || expires <= starts) throw new TypeError(invalid);
  return { tenant: id(p.tenant), workflow: id(p.workflow), obligation: id(p.obligation), action: id(p.action),
    revision: id(p.revision), ticket: id(p.ticket), user: id(p.user), group: id(p.group), environment: p.environment,
    starts, expires };
}

/** Private reference for the trusted host. Never export this as a public scope identifier. */
export function accessPlanRef(input: AccessPlan): string {
  const p = plan(input);
  const fields = [p.tenant, p.workflow, p.obligation, p.action, p.revision, p.ticket, p.user, p.group,
    p.environment, p.starts, p.expires];
  return createHash("sha256").update(JSON.stringify(["orynq:conduct:staging-access:v1", fields])).digest("hex");
}

/** Read-only, point-in-time observations. Neither provisions access nor assumes why membership changed. */
export function assessTemporaryAccess(input: AccessPlan, pinnedRef: string, readings: readonly AccessReading[], asOf: number): AccessFinding {
  const p = plan(input);
  if (pinnedRef !== accessPlanRef(p)) throw new TypeError(invalid);
  time(asOf);
  let firstPresent: number | null = null;
  let firstOverdue: number | null = null;
  let lastAbsentAfterExpiry: number | null = null;
  for (const value of snapshotList(readings, invalid)) {
    const r = snapshotRecord(value, ["tenant", "user", "group", "environment", "at", "present", "complete"], invalid);
    const at = time(r.at);
    if (r.tenant !== p.tenant || r.user !== p.user || r.group !== p.group || r.environment !== p.environment ||
        at > asOf || typeof r.present !== "boolean" || typeof r.complete !== "boolean") throw new TypeError(invalid);
    if (at < p.starts) continue;
    if (at < p.expires) {
      if (r.present) firstPresent = Math.min(firstPresent ?? at, at);
    } else if (r.present) {
      firstOverdue = Math.min(firstOverdue ?? at, at);
    } else if (r.complete) {
      lastAbsentAfterExpiry = Math.max(lastAbsentAfterExpiry ?? at, at);
    }
  }
  return Object.freeze({
    grant: firstPresent === null ? "unknown" : "observed",
    removal: asOf < p.expires ? "not-due" : firstOverdue !== null ? "overdue"
      : lastAbsentAfterExpiry !== null ? "absent" : "unknown",
    firstPresent, firstOverdue, lastAbsentAfterExpiry, asOf,
  });
}
