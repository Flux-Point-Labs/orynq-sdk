// [name, file, from, to]: `from` must match exactly once in packages/conduct/src/<file>.
const mismatch = '        : facts.some(fact => fact.status === "mismatch") ? "FACT_MISMATCH"\n';
const invalidValue = '        : checks.some(({ given }) => "gap" in given) ? "FACT_VALUE_INVALID"\n';
const unread = '        : facts.some((fact, i) => fact.status === "unknown" && rules[i]!.unknownBlocks) ? "FACT_UNKNOWN"';
const identical = "given.value === answer.value";

const lateChange = "if (last && !refusal && facts.every((fact, i) => fact.status === last.facts[i]!.status))";
const ended = 'now >= this.notAfter ? "MANDATE_EXPIRED"';

const comparison = [
  ["FCT01_case_folded", "facts.ts", identical, "String(given.value).toLowerCase() === String(answer.value).toLowerCase()"],
  ["FCT02_trimmed", "facts.ts", identical, "String(given.value).trim() === String(answer.value).trim()"],
  ["FCT03_canonical_unicode", "facts.ts", identical, "String(given.value).normalize() === String(answer.value).normalize()"],
  ["FCT04_compatible_unicode", "facts.ts", identical, 'String(given.value).normalize("NFKC") === String(answer.value).normalize("NFKC")'],
  ["FCT05_value_form", "facts.ts", "return { value: readFactValue(comparison, value) };", "return { value: value as FactValue };"],
  ["FCT06_read_form", "facts.ts", "value: readFactValue(comparison, row.value)", "value: row.value as FactValue"],
  ["FCT07_text_form", "fact-model.ts", "value => readId(value)", "value => value as FactValue"],
  ["FCT08_integer_form", "fact-model.ts", "value => readTime(value)", "value => value as FactValue"],
  ["FCT09_digest_form", "fact-model.ts", "value => readDigest(value)", "value => readId(value)"],
  ["FCT10_date_form", "fact-model.ts", "!/^\\d{4}-\\d{2}-\\d{2}$/.test(value)", "false"],
  ["FCT11_date_exists", "fact-model.ts", "!new Date(`${value}T00:00:00Z`).toISOString().startsWith(value)", "false"],
];

const reads = [
  ["FCT12_source", "facts.ts", " || row.source !== source", ""],
  ["FCT13_record", "facts.ts", "row.recordId !== recordId || ", ""],
  ["FCT14_name", "facts.ts", "row.name !== name || ", ""],
  ["FCT15_future", "facts.ts", "if (readAt > arrivedAt)", "if (false)"],
  ["FCT16_future_now", "facts.ts", "if (readAt > arrivedAt)", "if (readAt >= arrivedAt)"],
  ["FCT17_stale", "facts.ts", "at - answer.readAt > maxAgeSeconds", "false"],
  ["FCT18_age_exclusive", "facts.ts", "at - answer.readAt > maxAgeSeconds", "at - answer.readAt >= maxAgeSeconds"],
  ["FCT88_direct_answer_waits", "facts.ts", '"function" ? answer\n', '"function" ? await answer\n'],
  ["FCT89_waited_answer_dated_late", "facts.ts", "Object.getPrototypeOf(answer) === Promise.prototype", "false"],
  ["FCT96_then_read_twice", "facts.ts", "Object.getPrototypeOf(answer) === Promise.prototype", "true"],
  ["FCT97_then_read_twice_on_subclass", "facts.ts", "Object.getPrototypeOf(answer) === Promise.prototype", "answer instanceof Promise"],
  ["FCT98_then_without_answer", "facts.ts", "Reflect.apply(then, answer, settle)", "Reflect.apply(then, undefined, settle)"],
  ["FCT99_then_called_early", "facts.ts", "{ then: (...settle: unknown[]): unknown => Reflect.apply(then, answer, settle) }", "new Promise((...settle: unknown[]) => { Reflect.apply(then, answer, settle); })"],
  ["FCT100_source_case", "facts.ts", "row.source !== source", "String(row.source).toLowerCase() !== source.toLowerCase()"],
  ["FCT101_record_case", "facts.ts", "row.recordId !== recordId", "String(row.recordId).toLowerCase() !== recordId.toLowerCase()"],
  ["FCT102_name_case", "facts.ts", "row.name !== name", "String(row.name).toLowerCase() !== name.toLowerCase()"],
  ["FCT19_reader_throws", "facts.ts", 'catch {\n      return { gap: "READ_FAILED" };', "catch (cause) {\n      throw cause;"],
  ["FCT20_malformed_throws", "facts.ts", 'catch {\n      return { gap: "READ_MALFORMED" };', "catch (cause) {\n      throw cause;"],
  ["FCT21_missing", "facts.ts", 'if (read == null) return { gap: "READ_MISSING" };\n', ""],
  ["FCT22_request_open", "facts.ts", "Object.freeze({ recordId, name, source })", "{ recordId, name, source }"],
  ["FCT23_request_leaks", "facts.ts", "await this.ask(item.rule, recordId)", "await this.ask({ ...item.rule, source: String((item.given as Given).value) }, recordId)"],
];

const values = [
  ["FCT24_inherited", "facts.ts", "Object.hasOwn(holder, name)", "name in holder"],
  ["FCT25_two_values", "facts.ts", "if (holders.length > 1)", "if (false)"],
  ["FCT26_action_value", "facts.ts", "[action, values].filter", "[values].filter"],
  ["FCT27_missing_value", "facts.ts", "if (value == null)", "if (value === undefined)"],
  ["FCT28_malformed_value_throws", "facts.ts", 'catch {\n    return { gap: "VALUE_MALFORMED" };', "catch (cause) {\n    throw cause;"],
  ["FCT29_taken_late", "facts.ts", "({ ...item, answer:", "({ rule: item.rule, given: takeValue(item.rule, copy, values as object), answer:"],
  ["FCT85_action_type_reread", "facts.ts", "readId(ids.actionType, invalid)", "readId(task.actionType, invalid)"],
  ["FCT86_record_reread", "facts.ts", "readId(ids.recordId, invalid)", "readId(task.recordId, invalid)"],
  ["FCT30_action_reread", "facts.ts", "const copy = Object.freeze({ ...action });", "const copy = action;"],
  ["FCT31_returns_unchecked", "facts.ts", "Object.fromEntries(checks.map(({ rule, given }) => [rule.name, (given as Given).value]))", "{ ...values as object } as Record<string, FactValue>"],
];

const decision = [
  ["FCT32_mismatch_passes", "facts.ts", 'facts.some(fact => fact.status === "mismatch")', "false"],
  ["FCT33_unknown_passes", "facts.ts", "rules[i]!.unknownBlocks", "false"],
  ["FCT34_unknown_blocks", "facts.ts", " && rules[i]!.unknownBlocks", ""],
  ["FCT35_undeclared_passes", "facts.ts", '!rules ? "ACTION_TYPE_UNDECLARED"', '!rules ? null'],
  ["FCT36_unread_first", "facts.ts", mismatch + invalidValue + unread, `${unread}\n${mismatch}${invalidValue.trimEnd()}`],
  ["FCT65_invalid_value_passes", "facts.ts", invalidValue, ""],
  ["FCT66_invalid_value_optional", "facts.ts", '"gap" in given) ? "FACT_VALUE_INVALID"', '"gap" in given && rules.every(rule => rule.unknownBlocks)) ? "FACT_VALUE_INVALID"'],
  ["FCT67_missing_value_passes", "facts.ts", '"gap" in given) ? "FACT_VALUE_INVALID"', '"gap" in given && given.gap !== "VALUE_MISSING") ? "FACT_VALUE_INVALID"'],
  ["FCT68_malformed_value_passes", "facts.ts", '"gap" in given) ? "FACT_VALUE_INVALID"', '"gap" in given && given.gap !== "VALUE_MALFORMED") ? "FACT_VALUE_INVALID"'],
  ["FCT69_invalid_value_first", "facts.ts", mismatch + invalidValue, invalidValue + mismatch],
  ["FCT70_charge_hidden", "facts.ts", 'last, copy.kind === "payment")', "last)"],
  ["FCT71_egress_charged", "facts.ts", 'last, copy.kind === "payment")', "last, true)"],
  ["FCT72_always_charged", "facts.ts", "charged = false", "charged = true"],
  ["FCT73_denied_payment_charged", "facts.ts", "refuse(mandate.reason, checked)", 'refuse(mandate.reason, checked, copy.kind === "payment")'],
  ["FCT74_refused_payment_charged", "facts.ts", "refuse(checked.refusal, checked)", 'refuse(checked.refusal, checked, copy.kind === "payment")'],
  ["FCT75_action_type_trimmed", "facts.ts", "this.rules.get(actionType)", "this.rules.get(actionType.trim())"],
  ["FCT76_action_type_case", "facts.ts", "this.rules.get(actionType)", "this.rules.get(actionType.toLowerCase())"],
  ["FCT77_late_event_failure_ignored", "facts.ts", "await settle(checked)", "await settle(checked).catch(() => checked)"],
  ["FCT78_late_change_hidden", "facts.ts", lateChange, lateChange.replace("every", "some")],
  ["FCT37_refusal_reaches_mandate", "facts.ts", "if (checked.refusal) return", "if (checked.refusal && !(await guard.enforceAsync(copy)).allowed) return"],
  ["FCT38_mandate_denial", "facts.ts", "if (!mandate.allowed)", "if (false)"],
  ["FCT39_mandate_uncharged", "facts.ts", "await guard.enforceAsync(copy)", "guard.evaluate(copy)"],
  ["FCT40_stale_after_event", "facts.ts", lateChange, "if (last)"],
  ["FCT41_stale_after_mandate", "facts.ts", "await settle(checked)", "checked"],
  ["FCT42_event_not_awaited", "facts.ts", "await onEvent(", "void onEvent("],
];

const time = [
  ["FCT79_mismatch_ages", "facts.ts", 'status === "match" ? now : answer.arrivedAt', "now"],
  ["FCT80_match_keeps", "facts.ts", 'status === "match" ? now : answer.arrivedAt', "answer.arrivedAt"],
  ["FCT81_mandate_end_ignored", "facts.ts", ended, 'false ? "MANDATE_EXPIRED"'],
  ["FCT82_mandate_end_exclusive", "facts.ts", ended, 'now > this.notAfter ? "MANDATE_EXPIRED"'],
  ["FCT83_late_mandate_end_hidden", "facts.ts", "last && !refusal && ", "last && "],
  ["FCT90_early_end_charged", "facts.ts", "refuse(checked.refusal, checked)", 'refuse(checked.refusal, checked, checked.refusal === "MANDATE_EXPIRED" && copy.kind === "payment")'],
  ["FCT91_end_before_facts", "facts.ts", '!rules ? "ACTION_TYPE_UNDECLARED"', `${ended} : !rules ? "ACTION_TYPE_UNDECLARED"`],
  ["FCT92_end_before_mismatch", "facts.ts", mismatch, `        : ${ended}\n${mismatch}`],
  ["FCT93_end_before_invalid_value", "facts.ts", invalidValue, `        : ${ended}\n${invalidValue}`],
  ["FCT94_end_before_unread", "facts.ts", unread, `        : ${ended}\n${unread}`],
  ["FCT95_window_error_renamed", "guard.ts", "must be in the guard clock's current window", "must be in the current window"],
  ["FCT84_clock_forgets", "facts.ts", "const copy = Object.freeze({ ...action });", "const copy = Object.freeze({ ...action });\n    Object.assign(this, { clock: hostClock(this.config) });"],
];

const policy = [
  ["FCT43_mandate", "facts.ts", "policy.mandateCommitment !== copy.guard.mandateCommitment ||", "false ||"],
  ["FCT44_pin", "facts.ts", "factPolicyCommitment(policy) !== copy.policyRef", "false"],
  ["FCT45_reader_required", "facts.ts", 'typeof copy.readFact !== "function" || ', ""],
  ["FCT46_sink_required", "facts.ts", ' || typeof copy.onEvent !== "function"', ""],
  ["FCT47_key_length", "facts.ts", "if (digestKey.length !== 32)", "if (false)"],
  ["FCT48_key_shared", "facts.ts", 'snapshotBytes(copy.digestKey, "digest key must be 32 bytes")', "copy.digestKey"],
  ["FCT49_policy_shared", "facts.ts", "this.rules = new Map(policy.actions", "this.rules = new Map(copy.policy.actions"],
  ["FCT50_duplicate", "fact-model.ts", " || named.size !== rows.length", ""],
  ["FCT51_empty", "fact-model.ts", "!rows.length || ", ""],
  ["FCT52_order", "fact-model.ts", "[...named.keys()].sort()", "[...named.keys()]"],
  ["FCT53_comparison", "fact-model.ts", "!FORMS.has(row.comparison) || ", ""],
  ["FCT54_unknown_blocks_type", "fact-model.ts", ' || typeof row.unknownBlocks !== "boolean"', ""],
  ["FCT55_age_uncommitted", "fact-model.ts", "maxAgeSeconds: rule.maxAgeSeconds.toString()", 'maxAgeSeconds: "0"'],
  ["FCT56_policy_domain", "fact-model.ts", "orynq:conduct:fact-policy:v1", "orynq:conduct:restriction-policy:v1"],
];

const evidence = [
  ["FCT57_visibility", "facts.ts", 'visibility: "private"', 'visibility: "public"'],
  ["FCT58_plain_digest", "facts.ts", 'createHmac("sha256", this.config.digestKey).update(commitment(domain, payload)).digest("hex")', "commitment(domain, payload)"],
  ["FCT59_digest_across_facts", "facts.ts", "[rule.name, rule.comparison, side.value.toString()]", "[rule.comparison, side.value.toString()]"],
  ["FCT60_plain_action", "facts.ts", 'this.mac("orynq:conduct:fact-action:v1", actionDigestHex(copy))', "actionDigestHex(copy)"],
  ["FCT61_raw_record", "facts.ts", 'this.mac("orynq:conduct:fact-record:v1", recordId)', "recordId"],
  ["FCT62_read_time", "facts.ts", '"gap" in answer ? null : answer.readAt.toString()', "null"],
  ["FCT87_raw_payment", "facts.ts", "evaluatedAt: now.toString(), refusal,", "evaluatedAt: now.toString(), refusal, ...(copy.kind === \"payment\" ? { amount: copy.amount.toString(), counterparty: copy.counterparty } : {}),"],
  ["FCT63_event_open", "facts.ts", "return Object.freeze({ ...facts[i]!, valueMac:", "return ({ ...facts[i]!, valueMac:"],
];

const clock = [
  ["CLK01_backward", "clock.ts", "if (time < last)", "if (false)"],
  ["CLK02_not_kept", "clock.ts", "    last = time;\n", ""],
  ["CLK03_milliseconds", "clock.ts", "Math.floor(Date.now() / 1000)", "Date.now()"],
  ["CLK04_restrictions_ignore_host", "restrictions.ts", "hostClock(this.config)", "hostClock({})"],
  ["CLK05_facts_ignore_host", "facts.ts", "hostClock(this.config)", "hostClock({})"],
  ["CLK08_facts_object_lost", "facts.ts", "hostClock(this.config)", "hostClock({ now: this.config.now })"],
  ["CLK09_restrictions_object_lost", "restrictions.ts", "hostClock(this.config)", "hostClock({ now: this.config.now })"],
  ["CLK06_object_lost", "clock.ts", "host.now()", "(0, host.now)()"],
  ["CLK07_null_called", "clock.ts", "host.now ?", "host.now !== undefined ?"],
];

export const factMutants = [...comparison, ...reads, ...values, ...decision, ...time, ...policy, ...evidence, ...clock];
