// G1-03b (docs/measurements/G1-03b-upstream.md): faults in @accesskit-js/gateway/upstream (ADR-060 §4;
// 05 §1; G05 "許可先のみ", part of G04): the registration, the request, the answer's checks, the
// deadline and the caller's signal, and the late answer of a peer that ignores the abort. The stage is
// the upstream tests over loopback HTTP (Node's own fetch) and an injected fetch. The package is
// TypeScript: the first stage builds it, and `after` builds the restored sources. --test-timeout makes
// a fault that leaves a call waiting fail in seconds, not at the runner's limit.

const UP = "packages/gateway/src/upstream.ts";
const PKG = "packages/gateway/package.json";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/gateway"] };

export default {
  id: "G1-03b",
  record: "docs/measurements/G1-03b-upstream.md",
  stages: [
    build,
    { name: "upstream.test", argv: ["node", "--test", "--test-timeout=30000", "packages/gateway/test/upstream.test.mjs"] },
  ],
  after: [build],
  faults: [
    // Registration: where a call may go
    { name: "http:をinternalなしで許す", edits: [{ file: UP, find: "  if (url.protocol === 'http:' && internal === true) return origin;", replace: "  if (url.protocol === 'http:') return origin;" }] },
    { name: "originがURLの書く形かを見ない", edits: [{ file: UP, find: "  if (url.origin !== origin) throw new TypeError(`endpoint ${name}: origin must be scheme://host[:port] only, as URL writes it`);\n", replace: "" }] },
    { name: "GET以外のmethodを許す", edits: [{ file: UP, find: "  if (method !== undefined && method !== 'GET') throw new TypeError(`endpoint ${name}: method must be GET`);\n", replace: "" }] },
    { name: "3xxをokとして登録できる", edits: [{ file: UP, find: "code >= 200 && code <= 299 && code !== 204", replace: "code >= 200 && code <= 399 && code !== 204" }] },
    { name: "JSONでない型を登録できる", edits: [{ file: UP, find: " || !(contentType === 'application/json' || contentType.endsWith('+json'))", replace: "" }] },
    { name: "知らない項目を登録で黙って捨てる", edits: [{ file: UP, find: "  for (const key of Object.keys(given)) if (!known.has(key)) throw new TypeError(`endpoint ${name}: ${key} is not an endpoint field`);\n", replace: "" }] },
    // The request
    { name: "redirectに従う", edits: [{ file: UP, find: "redirect: 'manual', signal: both", replace: "redirect: 'follow' as 'manual', signal: both" }] },
    { name: "Accept-Encoding: identityを送らない", edits: [{ file: UP, find: "'accept-encoding': 'identity', ", replace: "" }] },
    { name: "固定のUser-Agentを送らない", edits: [{ file: UP, find: ", 'user-agent': USER_AGENT };", replace: " };" }] },
    { name: "引数が1つのsegmentかを見ない", edits: [{ file: UP, find: "    if (segments === null || segments.length !== 1) return null;", replace: "    if (segments === null) return null;" }] },
    { name: "引数の長さに上限がない", edits: [{ file: UP, find: "v.length <= MAX_PARAM ? canonicalSegments(`/${v}`) : null", replace: "canonicalSegments(`/${v}`)" }] },
    { name: "credentialsの値を検査しない", edits: [{ file: UP, find: "typeof value !== 'string' || !HEADER_VALUE.test(value)", replace: "typeof value !== 'string'" }] },
    { name: "abort済みでもcredentialsを呼ぶ", edits: [{ file: UP, find: "    if (signal?.aborted === true) return ABORTED;\n    const deadline", replace: "    const deadline" }] },
    // The answer
    { name: "表にないstatusも受ける", edits: [{ file: UP, find: "      if (meaning === undefined) throw new Stop(UNAVAILABLE.bad_status);\n", replace: "" }] },
    { name: "Content-Encodingを見ない", edits: [{ file: UP, find: "      if (!identityEncoding(res.headers.get('content-encoding'))) throw new Stop(UNAVAILABLE.encoding);\n", replace: "" }] },
    { name: "brだけを拒否する", edits: [{ file: UP, find: "  return value === null || value.trim().toLowerCase() === 'identity';", replace: "  return value === null || value.trim().toLowerCase() !== 'br';" }] },
    { name: "Content-Typeを見ない", edits: [{ file: UP, find: "      if (!acceptableType(res.headers.get('content-type'), e.contentType)) throw new Stop(UNAVAILABLE.bad_type);\n", replace: "" }] },
    { name: "UTF-8以外のcharsetを許す", edits: [{ file: UP, find: "  return params.every((p) => p === 'charset=utf-8' || p === 'charset=\"utf-8\"');", replace: "  return params.every((p) => p.startsWith('charset='));" }] },
    { name: "宣言のContent-Lengthを見ない", edits: [{ file: UP, find: "      if (declared !== null && (!DECLARED_LENGTH.test(declared.trim()) || Number(declared.trim()) > e.limits.maxBytes)) throw new Stop(UNAVAILABLE.too_large);\n", replace: "" }] },
    { name: "読んだbytesを数えない", edits: [{ file: UP, find: "{ maxBodyBytes: e.limits.maxBytes, maxBodyChunks: e.limits.maxChunks }", replace: "{ maxBodyBytes: Number.MAX_SAFE_INTEGER, maxBodyChunks: e.limits.maxChunks }" }] },
    { name: "chunkの数を数えない", edits: [{ file: UP, find: "{ maxBodyBytes: e.limits.maxBytes, maxBodyChunks: e.limits.maxChunks }", replace: "{ maxBodyBytes: e.limits.maxBytes, maxBodyChunks: Number.MAX_SAFE_INTEGER }" }] },
    { name: "JSONの深さとnode数にendpointの上限を使わない", edits: [{ file: UP, find: "parseStrictJson(read.bytes, { maxDepth: e.limits.maxDepth, maxNodes: e.limits.maxNodes })", replace: "parseStrictJson(read.bytes, { maxDepth: 64, maxNodes: 1000000 })" }] },
    { name: "本文をJSON.parseだけで解釈する", edits: [{ file: UP, find: "      const json = parseStrictJson(read.bytes, { maxDepth: e.limits.maxDepth, maxNodes: e.limits.maxNodes });\n      if (json.status !== 'ok') return UNAVAILABLE.bad_json;\n      return freeze({ status: 'ok', value: json.value });", replace: "      try {\n        return freeze({ status: 'ok', value: JSON.parse(new TextDecoder().decode(read.bytes)) as JsonValue });\n      } catch {\n        return UNAVAILABLE.bad_json;\n      }" }] },
    // The deadline, the caller's signal and the late peer (G04)
    { name: "締切のtimerを消さない", edits: [{ file: UP, find: "      clearTimeout(timer);\n", replace: "" }] },
    { name: "締切のtimerがabortしない", edits: [{ file: UP, find: "setTimeout(() => deadline.abort(new DOMException('The upstream deadline passed', 'TimeoutError')), e.limits.deadlineMs)", replace: "setTimeout(() => undefined, e.limits.deadlineMs)" }] },
    { name: "呼出し側のsignalをfetchに渡さない", edits: [{ file: UP, find: "redirect: 'manual', signal: both", replace: "redirect: 'manual', signal: deadline.signal" }] },
    { name: "fetchをabortと競争させない", edits: [{ file: UP, find: "    signal.addEventListener('abort', onAbort, { once: true });\n    work.then(", replace: "    work.then(" }] },
    { name: "遅れて来た答えの本文をcancelしない", edits: [{ file: UP, find: "    if (v instanceof Response) v.body?.cancel().catch(() => undefined);", replace: "    void v;" }] },
    { name: "呼出し側のabortを締切と呼ぶ", edits: [{ file: UP, find: "(signal?.aborted === true ? ABORTED : deadline.signal.aborted ? DEADLINE : undefined)", replace: "(signal?.aborted === true ? DEADLINE : deadline.signal.aborted ? DEADLINE : undefined)" }] },
    // The result and observe
    { name: "observeの例外が呼出しを壊す", edits: [{ file: UP, find: "    try {\n      observe?.(freeze({ endpoint, outcome }));\n    } catch {\n      // A metric never changes a call.\n    }", replace: "    observe?.(freeze({ endpoint, outcome }));" }] },
    { name: "fetchの例外を投げる", edits: [{ file: UP, find: "      if (err instanceof Stop) return err.result;\n      return ended() ?? UNAVAILABLE.network;", replace: "      if (err instanceof Stop) return err.result;\n      throw err;" }] },
    { name: "./upstreamを出さない", edits: [{ file: PKG, find: "    \"./upstream\": {\n      \"types\": \"./dist/upstream.d.ts\",\n      \"default\": \"./dist/upstream.js\"\n    },\n", replace: "" }] },
  ],
};
