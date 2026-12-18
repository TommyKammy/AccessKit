// G1-02e (docs/measurements/G1-02e-gateway-decisions.md): faults in the request's deadline timer, in
// the order of the answer's size check, in the answer's etag, in the error codes (@accesskit/gateway,
// ADR-059 §4, §6; DOC-09 H-2(2), M-2(1); DOC-10 (b), (d)) and in the ./json entry (DOC-10 (c)).
// The stages are the answer tests and the strict JSON tests through fetch(Request) and the module,
// and the gateway's tests over loopback HTTP. The package is TypeScript: the first stage builds it, and
// `after` builds the restored sources.

const INDEX = "packages/gateway/src/index.ts";
const JSON_TS = "packages/gateway/src/json.ts";
const PKG = "packages/gateway/package.json";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/gateway"] };

export default {
  id: "G1-02e",
  record: "docs/measurements/G1-02e-gateway-decisions.md",
  stages: [
    build,
    { name: "answer.test", argv: ["node", "--test", "packages/gateway/test/answer.test.mjs"] },
    { name: "json.test", argv: ["node", "--test", "packages/gateway/test/json.test.mjs"] },
    { name: "gateway.test", argv: ["node", "--test", "packages/gateway/test/gateway.test.mjs"] },
  ],
  after: [build],
  faults: [
    // The deadline timer (H-2(2))
    { name: "締切のtimerを消さない", edits: [{ file: INDEX, find: "      clearTimeout(timer);\n", replace: "" }] },
    { name: "締切にAbortSignal.timeoutも使う", edits: [{ file: INDEX, find: "AbortSignal.any([request.signal, deadline.signal])", replace: "AbortSignal.any([request.signal, deadline.signal, AbortSignal.timeout(limits.deadlineMs)])" }] },
    { name: "締切のtimerがabortしない", edits: [{ file: INDEX, find: "setTimeout(() => deadline.abort(new DOMException('The request deadline passed', 'TimeoutError')), limits.deadlineMs)", replace: "setTimeout(() => undefined, limits.deadlineMs)" }] },
    // The answer's size, before it is copied, encoded or decoded (M-2(1))
    { name: "bytesの大きさをコピーと解釈の後で見る", edits: [{ file: INDEX, find: "    if (answer.bytes.byteLength > limits.maxResponseBytes) return null;\n", replace: "" }] },
    { name: "本文の長さをencodeの前に見ない", edits: [{ file: INDEX, find: "    if (text.length > limits.maxResponseBytes) return null;\n", replace: "" }] },
    { name: "encodeした本文の大きさを見ない", edits: [{ file: INDEX, find: "  if (bytes.byteLength > limits.maxResponseBytes) return null;\n  return { status, bytes,", replace: "  return { status, bytes," }] },
    // The etag (DOC-10 (b))
    { name: "etagを200・201以外にも許す", edits: [{ file: INDEX, find: " || !ETAG_STATUSES.includes(status)", replace: "" }] },
    { name: "etagの文字を検査しない", edits: [{ file: INDEX, find: "!ETAG_VALUE.test(etag)", replace: "etag.length === 0" }] },
    { name: "etagに引用符を許す", edits: [{ file: INDEX, find: "const ETAG_VALUE = /^[\\x21\\x23-\\x7e]{1,256}$/;", replace: "const ETAG_VALUE = /^[\\x21-\\x7e]{1,256}$/;" }] },
    { name: "etagの長さに上限がない", edits: [{ file: INDEX, find: "const ETAG_VALUE = /^[\\x21\\x23-\\x7e]{1,256}$/;", replace: "const ETAG_VALUE = /^[\\x21\\x23-\\x7e]{1,}$/;" }] },
    { name: "etagに空を許す", edits: [{ file: INDEX, find: "const ETAG_VALUE = /^[\\x21\\x23-\\x7e]{1,256}$/;", replace: "const ETAG_VALUE = /^[\\x21\\x23-\\x7e]{0,256}$/;" }] },
    { name: "etagの型を検査しない", edits: [{ file: INDEX, find: "(typeof etag !== 'string' || !ETAG_VALUE.test(etag)", replace: "(!ETAG_VALUE.test(String(etag))" }] },
    { name: "ETagを引用符なしで送る", edits: [{ file: INDEX, find: "{ etag: `\"${out.etag}\"` }", replace: "{ etag: out.etag }" }] },
    { name: "ETagを送らない", edits: [{ file: INDEX, find: "    return respond(out.status, out.bytes, out.etag === undefined ? {} : { etag: `\"${out.etag}\"` });", replace: "    return respond(out.status, out.bytes);" }] },
    // The error codes (DOC-10 (d))
    { name: "401のcodeをunauthorizedに戻す", edits: [
      { file: INDEX, find: "  readonly 401: 'unauthenticated';", replace: "  readonly 401: 'unauthorized';" },
      { file: INDEX, find: "  401: 'unauthenticated',", replace: "  401: 'unauthorized'," },
    ] },
    { name: "500のcodeをinternalに戻す", edits: [
      { file: INDEX, find: "  readonly 500: 'internal_error';", replace: "  readonly 500: 'internal';" },
      { file: INDEX, find: "  500: 'internal_error',", replace: "  500: 'internal'," },
    ] },
    // The ./json entry (DOC-10 (c))
    { name: "./jsonを出さない", edits: [{ file: PKG, find: "    \"./json\": {\n      \"types\": \"./dist/json.d.ts\",\n      \"default\": \"./dist/json.js\"\n    },\n", replace: "" }] },
    { name: "limitsの範囲を検査しない", edits: [{ file: JSON_TS, find: "      throw new TypeError(`limits.${key} must be an integer from ${min} to ${max}`);", replace: "      void key;" }] },
    { name: "limitsを2回読む", edits: [{ file: JSON_TS, find: "  if (!scan(text, checked)) return INVALID;", replace: "  if (!scan(text, limits)) return INVALID;" }] },
    { name: "bytesの型を検査しない", edits: [{ file: JSON_TS, find: "  if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes must be a Uint8Array');\n", replace: "" }] },
    { name: "textの型を検査しない", edits: [{ file: JSON_TS, find: "  if (typeof text !== 'string') throw new TypeError('text must be a string');\n", replace: "" }] },
  ],
};
