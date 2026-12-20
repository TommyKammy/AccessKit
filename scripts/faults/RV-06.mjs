// RV-06 (docs/measurements/RV-06-audit-delivery.md): faults in the fixes of DOC-17 R-08 and R-09 — the
// Retraced sink takes https by default (plain http only with allowHttp: true) and validates each event
// at deliver; deliverOnce claims nothing, and calls no sink, once the host's signal has ended.

const RETRACED = "packages/audit/src/retraced.ts";
const OUTBOX = "packages/audit-kysely/src/index.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/audit", "packages/audit-kysely"] };
const unit = { name: "audit.test", argv: ["node", "--test", "packages/audit/test/retraced.test.mjs", "packages/audit-kysely/test/outbox.test.mjs"] };
const HTTPS = "  if (!allowHttp && !baseUrl.startsWith('https://')) throw new TypeError('baseUrl: https (plain http only with allowHttp: true)');";

export default {
  id: "RV-06",
  record: "docs/measurements/RV-06-audit-delivery.md",
  stages: [build, unit],
  after: [build],
  faults: [
    { name: "httpを既定で許す（直す前）", edits: [{ file: RETRACED, find: HTTPS, replace: "" }] },
    { name: "allowHttpの既定をtrueにする", edits: [{ file: RETRACED, find: "version, allowHttp = false } = options;", replace: "version, allowHttp = true } = options;" }] },
    { name: "allowHttpの型を確かめない", edits: [{ file: RETRACED, find: "  if (typeof allowHttp !== 'boolean') throw new TypeError('allowHttp: a boolean');\n", replace: "" }] },
    { name: "deliverでイベントを確かめない（直す前）", edits: [{ file: RETRACED, find: "        if (checked.status !== 'ok') return Object.freeze({ status: 'rejected', reason: 'invalid_event' });\n        const body = retracedEventOf(checked.event, eventOptions);", replace: "        void checked;\n        const body = retracedEventOf(event, eventOptions);" }] },
    { name: "確かめた写しでなく元のイベントを送る", edits: [{ file: RETRACED, find: "const body = retracedEventOf(checked.event, eventOptions);", replace: "const body = retracedEventOf(event, eventOptions);" }] },
    { name: "中止済みでもclaimする（直す前）", edits: [{ file: OUTBOX, find: "  if (signal.aborted) return undefined;\n  const row = await claimNext", replace: "  const row = await claimNext" }] },
    { name: "claim中の中止でsinkを呼ぶ", edits: [{ file: OUTBOX, find: "  if (signal.aborted) return out(await release(db, { table, eventId, attempts }) ? 'released' : 'claim_lost', 'aborted');\n", replace: "" }] },
  ],
};
