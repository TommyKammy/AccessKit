// RV-08 (docs/measurements/RV-08-gateway-close.md): faults in the fix of DOC-17 R-11 — every Gateway
// answer made while the request may still carry an unread body has Connection: close; an answer after
// the body was read, or to a request without one, does not.

const GW = "packages/gateway/src/index.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/gateway"] };
const unit = { name: "gateway.test", argv: ["node", "--test", "--test-timeout=60000", "packages/gateway/test/gateway.test.mjs"] };

export default {
  id: "RV-08",
  record: "docs/measurements/RV-08-gateway-close.md",
  stages: [build, unit],
  after: [build],
  faults: [
    { name: "早い答えに付けない（直す前）", edits: [{ file: GW, find: "      if (bodyLeft(request)) {", replace: "      if (false as boolean) {" }] },
    { name: "読んだ本文でも閉じる", edits: [{ file: GW, find: "  if (request.bodyUsed) return false;\n", replace: "" }] },
    { name: "本文のstreamを見ない", edits: [{ file: GW, find: "  if (request.body !== null) return true;\n", replace: "" }] },
    { name: "本文のない要求でも閉じる", edits: [{ file: GW, find: "  return request.headers.get('transfer-encoding') !== null || (length !== null && length.trim() !== '0');", replace: "  return true;" }] },
  ],
};
