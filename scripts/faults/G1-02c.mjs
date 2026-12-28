// G1-02c (docs/measurements/G1-02c-bearer.md): faults in the gateway's Bearer authentication
// (src/bearer.ts, ADR-059 §7) and its limit on concurrent requests (src/index.ts, §4). The stages are
// the Bearer tests (with the real JWKS verifier of @accesskit-js/identity-jose), the concurrency tests
// and the gateway's own tests. The package is TypeScript: the first stage builds it, and `after`
// builds the restored sources again.

const INDEX = "packages/gateway/src/index.ts";
const BEARER = "packages/gateway/src/bearer.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/gateway"] };
const REGEX = "const BEARER = /^bearer ([A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+)$/i;";

export default {
  id: "G1-02c",
  record: "docs/measurements/G1-02c-bearer.md",
  stages: [
    build,
    { name: "bearer.test", argv: ["node", "--test", "packages/gateway/test/bearer.test.mjs"] },
    { name: "concurrency.test", argv: ["node", "--test", "packages/gateway/test/concurrency.test.mjs"] },
    { name: "gateway.test", argv: ["node", "--test", "packages/gateway/test/gateway.test.mjs"] },
  ],
  after: [build],
  faults: [
    // §7: the Authorization header
    { name: "schemeの大文字・小文字を区別する", edits: [{ file: BEARER, find: REGEX, replace: REGEX.replace(")$/i;", ")$/;").replace("^bearer", "^Bearer") }] },
    { name: "schemeの後の空白を1つ以上認める", edits: [{ file: BEARER, find: REGEX, replace: REGEX.replace("^bearer (", "^bearer +(") }] },
    { name: "tokenの文字を問わない", edits: [{ file: BEARER, find: REGEX, replace: "const BEARER = /^bearer (\\S+)$/i;" }] },
    { name: "tokenの後を見ない（2つ目のヘッダー・パラメーターを通す）", edits: [{ file: BEARER, find: REGEX, replace: REGEX.replace(")$/i;", ")/i;") }] },
    { name: "tokenの段の数を問わない", edits: [{ file: BEARER, find: REGEX, replace: "const BEARER = /^bearer ([A-Za-z0-9_.-]+)$/i;" }] },
    // §7: the verifier's result
    { name: "rejectedを503にする", edits: [{ file: BEARER, find: "    if (result.status === 'rejected') return REJECTED;", replace: "    if (result.status === 'rejected') return UNAVAILABLE;" }] },
    { name: "unavailableを401にする", edits: [{ file: BEARER, find: "    if (result.status === 'unavailable') return UNAVAILABLE;", replace: "    if (result.status === 'unavailable') return REJECTED;" }] },
    { name: "verified以外の結果を通す", edits: [{ file: BEARER, find: "    if (result.status !== 'verified') throw new TypeError('verify returned an unknown result');\n", replace: "" }] },
    { name: "verifiedの項目を検査しない", edits: [
      { file: BEARER, find: "    if (typeof profileId !== 'string' || typeof issuer !== 'string' || typeof subject !== 'string') {\n      throw new TypeError('verify returned an unknown result');\n    }\n", replace: "" },
      { file: BEARER, find: "    return resolve(Object.freeze({ profileId, issuer, subject }), signal);", replace: "    return resolve(Object.freeze({ profileId, issuer, subject }) as VerifiedIdentity, signal);" },
    ] },
    { name: "resolveに検証の結果をそのまま渡す", edits: [{ file: BEARER, find: "    return resolve(Object.freeze({ profileId, issuer, subject }), signal);", replace: "    return resolve(result as unknown as VerifiedIdentity, signal);" }] },
    { name: "resolveに渡すidentityをfreezeしない", edits: [{ file: BEARER, find: "    return resolve(Object.freeze({ profileId, issuer, subject }), signal);", replace: "    return resolve({ profileId, issuer, subject }, signal);" }] },
    { name: "時刻の値を検査しない", edits: [{ file: BEARER, find: "    if (!(time instanceof Date) || !Number.isFinite(time.getTime())) throw new TypeError('now() must return a valid Date');\n", replace: "" }] },
    { name: "形の違うヘッダーでも時刻を読む", edits: [{ file: BEARER, find: "    const token = bearerToken(headers);\n    if (token === null) return REJECTED;\n    const time = now();", replace: "    const time = now();\n    const token = bearerToken(headers);\n    if (token === null) return REJECTED;" }] },
    // §4: concurrency
    { name: "同時数を検査しない", edits: [{ file: INDEX, find: "      if (active >= limits.maxConcurrent) return failure(503, correlationId);\n", replace: "" }] },
    { name: "同時数の上限を1つ緩める", edits: [{ file: INDEX, find: "      if (active >= limits.maxConcurrent) return failure(503, correlationId);", replace: "      if (active > limits.maxConcurrent) return failure(503, correlationId);" }] },
    { name: "答えを返したら枠を返す（hostの関数を待たない）", edits: [{ file: INDEX, find: "          if (left || !place.answered || place.running > 0) return;", replace: "          if (left || !place.answered) return;" }] },
    // PR #75 review: the place came back after the caller's continuation (Promise.all(held).then).
    { name: "枠を答えの後で遅れて返す（Promise.allの後）", edits: [{ file: INDEX, find: "        place.answered = true;\n        place.leave();", replace: "        place.answered = true;\n        void Promise.all([Promise.resolve().then(() => undefined)]).then(() => place.leave());" }] },
    { name: "認証の関数を枠で待たない", edits: [{ file: INDEX, find: "      auth = authOf<P>(await within(() => authenticate(headers, signal), signal, p.place));", replace: "      auth = authOf<P>(await within(() => authenticate(headers, signal), signal, { running: 0, answered: false, leave() {} }));" }] },
    { name: "handlerを枠で待たない", edits: [{ file: INDEX, find: "      answer = await within(() => route.handle(input), signal, p.place);", replace: "      answer = await within(() => route.handle(input), signal, { running: 0, answered: false, leave() {} });" }] },
    { name: "枠を返さない", edits: [{ file: INDEX, find: "          left = true;\n          active--;", replace: "          left = true;" }] },
    { name: "routeのない要求にも枠を使う（404の前に503）", edits: [{ file: INDEX, find: "      if (allowed.length === 0) return failure(404, correlationId);", replace: "      if (active >= limits.maxConcurrent) return failure(503, correlationId);\n      if (allowed.length === 0) return failure(404, correlationId);" }] },
    { name: "同時数の範囲に0を認める", edits: [{ file: INDEX, find: "  maxConcurrent: [1, 65536],", replace: "  maxConcurrent: [0, 65536]," }] },
  ],
};
