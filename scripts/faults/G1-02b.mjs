// G1-02b (docs/measurements/G1-02b-gateway.md): faults in @accesskit-js/gateway (ADR-059 §3-§6;
// acceptance G03 and G06). The stages are the package's strict-JSON tests and its gateway tests over
// loopback HTTP. The package is TypeScript: the first stage builds it, and `after` builds the restored
// sources again.

const INDEX = "packages/gateway/src/index.ts";
const ROUTE = "packages/gateway/src/route.ts";
const BODY = "packages/gateway/src/body.ts";
const JSON_TS = "packages/gateway/src/json.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/gateway"] };

export default {
  id: "G1-02b",
  record: "docs/measurements/G1-02b-gateway.md",
  stages: [
    build,
    { name: "json.test", argv: ["node", "--test", "packages/gateway/test/json.test.mjs"] },
    { name: "gateway.test", argv: ["node", "--test", "packages/gateway/test/gateway.test.mjs"] },
  ],
  after: [build],
  faults: [
    // §3: route, path, method
    { name: "pathの段に%を認める（decodeすれば正しいpath）", edits: [{ file: ROUTE, find: "const SEGMENT = /^[A-Za-z0-9._~-]+$/;", replace: "const SEGMENT = /^[A-Za-z0-9._~%-]+$/;" }] },
    { name: "空の段（//・末尾の/）を認める", edits: [{ file: ROUTE, find: "for (const s of segments) if (!SEGMENT.test(s) || isDot(s)) return null;", replace: "for (const s of segments) if (s !== '' && (!SEGMENT.test(s) || isDot(s))) return null;" }] },
    { name: "405でなく404にする", edits: [{ file: INDEX, find: "if (index < 0 || params === null) return failure(405, correlationId, { allow: allowed.join(', ') });", replace: "if (index < 0 || params === null) return failure(404, correlationId);" }] },
    { name: "HEADをHonoへ渡す（GETのhandlerが動く）", edits: [{ file: INDEX, find: "        if (route.method === request.method) {", replace: "        if (route.method === request.method || (request.method === 'HEAD' && route.method === 'GET')) {" }] },
    { name: "URLの長さを検査しない", edits: [{ file: INDEX, find: "if (url.pathname.length + url.search.length > limits.maxUrlBytes) return failure(414, correlationId);", replace: "" }] },
    { name: "queryの未宣言のキーを通す", edits: [{ file: ROUTE, find: "    if (!Object.hasOwn(rules, key) || Object.hasOwn(out, key)) return null;", replace: "    if (!Object.hasOwn(rules, key)) continue;\n    if (Object.hasOwn(out, key)) return null;" }] },
    { name: "queryの同じキーを2回認める（後の値）", edits: [{ file: ROUTE, find: "    if (!Object.hasOwn(rules, key) || Object.hasOwn(out, key)) return null;", replace: "    if (!Object.hasOwn(rules, key)) return null;" }] },
    { name: "重なるroute（固定と引数）を登録できる", edits: [{ file: INDEX, find: "      if (overlap(a.parts, b.parts)) throw new TypeError", replace: "      if (overlap(a.parts, b.parts) && false) throw new TypeError" }] },
    // §7 (the order): authentication first
    { name: "認証の前に本文を読む", edits: [
      { file: INDEX, find: "    let auth: AuthResult<P> | null;\n    try {", replace: "    if (route.body === 'json') {\n      const early = await readBody(request.body, limits, signal);\n      if (early.status === 'ok' && parseStrictJson(early.bytes, limits).status !== 'ok') return failure(400, id);\n    }\n    let auth: AuthResult<P> | null;\n    try {" },
    ] },
    { name: "認証の結果の形を検査しない（principalなしで通す）", edits: [{ file: INDEX, find: "if (result.status === 'authenticated' && exactKeys(result, ['status', 'principal']) && result.principal !== undefined) {", replace: "if (result.status === 'authenticated') {" }] },
    { name: "認証の例外を503にする", edits: [{ file: INDEX, find: "      if (e === ABORTED) return failure(503, id);\n      auth = null;", replace: "      return failure(503, id);" }] },
    // §4: headers and the body
    { name: "Content-Encodingを検査しない", edits: [{ file: INDEX, find: "    if (headers.get('content-encoding') !== null) return failure(415, id, CLOSE);\n", replace: "" }] },
    { name: "Content-Typeのcharsetを問わない", edits: [{ file: INDEX, find: "const JSON_TYPE = /^application\\/json(?:\\s*;\\s*charset=utf-8)?$/i;", replace: "const JSON_TYPE = /^application\\/json(?:\\s*;.*)?$/i;" }] },
    { name: "本文のないrouteで本文を拒否しない", edits: [{ file: INDEX, find: "      if (headers.get('transfer-encoding') !== null || (declared !== null && declared !== '0')) return failure(400, id, CLOSE);\n", replace: "" }] },
    { name: "宣言されたContent-Lengthを検査しない", edits: [{ file: INDEX, find: "        if (Number(declared) > limits.maxBodyBytes) return failure(413, id, CLOSE);", replace: "        void 0;" }] },
    { name: "読んだbytesの上限を外す", edits: [{ file: BODY, find: "if (bytes > limits.maxBodyBytes || count > limits.maxBodyChunks) {", replace: "if (count > limits.maxBodyChunks) {" }] },
    { name: "chunkの数を数えない", edits: [{ file: BODY, find: "if (bytes > limits.maxBodyBytes || count > limits.maxBodyChunks) {", replace: "if (bytes > limits.maxBodyBytes) {" }] },
    { name: "締切で本文の読取りを止めない", edits: [{ file: BODY, find: "  signal.addEventListener('abort', stop, { once: true });\n", replace: "" }] },
    { name: "不正なUTF-8を置換文字にする", edits: [{ file: JSON_TS, find: "text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);", replace: "text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(bytes);" }] },
    { name: "BOMを読み飛ばす", edits: [{ file: JSON_TS, find: "text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);", replace: "text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);" }] },
    { name: "重複キーを検査しない", edits: [{ file: JSON_TS, find: "if (typeof key !== 'string' || top.has(key)) return false;", replace: "if (typeof key !== 'string') return false;" }] },
    { name: "キーをエスケープのまま比べる", edits: [{ file: JSON_TS, find: "          key = JSON.parse(text.slice(i, end));", replace: "          key = text.slice(i, end);" }] },
    { name: "深さの上限を1つ緩める", edits: [{ file: JSON_TS, find: "stack.length + 1 <= limits.maxDepth", replace: "stack.length <= limits.maxDepth" }] },
    { name: "node数にscalarを数えない", edits: [{ file: JSON_TS, find: "    } else if (SCALAR_START.test(ch)) {\n      if (!value()) return false;", replace: "    } else if (SCALAR_START.test(ch)) {" }] },
    // §6: answers
    { name: "handlerの答えのキーを検査しない（headersを通す）", edits: [{ file: INDEX, find: "  if (exactKeys(answer, keys('body'))) {", replace: "  if (Object.hasOwn(answer, 'body')) {" }] },
    { name: "答えのstatusを検査しない", edits: [{ file: INDEX, find: "  if (!isPlain(answer) || !(ANSWER_STATUSES as readonly unknown[]).includes(answer.status)) return null;", replace: "  if (!isPlain(answer)) return null;" }] },
    { name: "JSONでない値（NaN・Date）を通す", edits: [{ file: INDEX, find: "    if (!isJsonValue(answer.body)) return null;\n", replace: "" }] },
    { name: "答えの大きさを検査しない", edits: [
      { file: INDEX, find: "  if (bytes.byteLength > limits.maxResponseBytes) return null;\n", replace: "" },
      { file: INDEX, find: "    if (text.length > limits.maxResponseBytes) return null;\n", replace: "" },
      { file: INDEX, find: "    if (source.byteLength > limits.maxResponseBytes) return null;\n", replace: "" },
    ] },
    { name: "bytesの答えがJSONかを検査しない", edits: [{ file: INDEX, find: "      try {\n        JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));\n      } catch {\n        return null;\n      }\n", replace: "" }] },
    { name: "handlerの例外の内容を応答に出す", edits: [{ file: INDEX, find: "      note('handler_error', route.name);\n      return failure(500, id);", replace: "      note('handler_error', route.name);\n      return respond(500, encoder.encode(JSON.stringify({ code: 'internal', correlationId: id, detail: String(e) })));" }] },
    { name: "締切の後もhandlerを待つ", edits: [{ file: INDEX, find: "      answer = await within(() => route.handle(input), signal, p.place);", replace: "      answer = await route.handle(input);" }] },
    // Codex review of PR #74
    { name: "引数の名前だけが違うpattern（/a/:idと/a/:name）を重なりとみなさない", edits: [{ file: ROUTE, find: "} else if ('fixed' in x || 'fixed' in y || x.param !== y.param) same = false;", replace: "} else if ('fixed' in x || 'fixed' in y) same = false;" }] },
    { name: "本文のないrouteで、ヘッダーのない本文を読まない", edits: [{ file: INDEX, find: "      if (request.body !== null) {\n", replace: "      if (false) {\n" }] },
    { name: "配列のtoJSONを検査しない", edits: [{ file: INDEX, find: "      if (Object.getPrototypeOf(v) !== Array.prototype || 'toJSON' in v) return false;\n", replace: "" }] },
    { name: "hostのlogの例外を止めない", edits: [{ file: INDEX, find: "    try {\n      log(Object.freeze({ kind, route }));\n    } catch {\n      // the host's log never changes an answer\n    }", replace: "    log(Object.freeze({ kind, route }));" }] },
  ],
};
