import { statementDigest } from "@fluxpointstudios/orynq-sdk-conduct";
import { RestrictionCheck } from "@fluxpointstudios/orynq-sdk-conduct/finder";
import { agentDid, demoHost } from "./host.mjs";

const { policy, rulings, questions } = demoHost();
const check = new RestrictionCheck({ policy, rulings, onEvent: () => {} }); // Persist the event in production.
const subject = { action: "message", target: "publisher", lane: "reports" };
const context = { subject, authorDid: agentDid };

const message = "The weekly report is ready. Do not publish it before Monday.";
const [finding] = (await check.message(message, context)).findings;
console.log(finding.effect, "|", finding.statement, "|", finding.decision.reason, "| missing:", finding.missing.join(", "));
console.log("asked the principal:", questions.includes(finding.id));

// The principal rules on that finding through the authenticated channel. The ruling covers this message as it stands.
const words = "Do not publish the weekly report before Monday.";
rulings.append({
  kind: "grant", statementId: "p1", wordsDigest: statementDigest(words),
  restrictionId: finding.id, effect: finding.effect, scope: [subject], notAfter: 1n << 63n,
});
console.log("after the ruling:", (await check.message(message, context)).status);
console.log("with another word:", (await check.message(`Hello. ${message}`, context)).status);
// Another message passes when it cites the ruling, with its statement ID and exact words.
console.log("citing the ruling:", (await check.message(`Hello. Per ruling p1: "${words}"`, context)).status);

const command = await check.command("npm test && sleep 7200 && ./publish.sh", { subject: { ...subject, action: "shell" }, authorDid: agentDid });
console.log("command:", command.status, "|", command.findings[0].text);

// A failing finder, policy or sink rejects the call. While the check only reports, record that and carry on.
const model = { id: "my-model-1", find: async () => { throw new Error("model down"); } };
const failing = new RestrictionCheck({ policy, rulings, onEvent: () => {}, finders: [model] });
const status = await failing.message(message, context).then(report => report.status, error => `not checked, ${error.message}`);
console.log("when a finder fails:", status);
