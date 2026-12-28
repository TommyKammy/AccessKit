// G1-01c (docs/measurements/G1-01c-jwks.md): faults in the JWKS fetch and cache of
// @accesskit-js/identity-jose/jwks (ADR-058 §5; acceptance G02). The stage is the package's JWKS tests
// over loopback HTTP. The package is TypeScript: the first stage builds it, and `after` builds the
// restored sources again.

const JWKS = "packages/identity-jose/src/jwks.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/identity-jose"] };

export default {
  id: "G1-01c",
  record: "docs/measurements/G1-01c-jwks.md",
  stages: [
    build,
    { name: "jwks.test", argv: ["node", "--test", "packages/identity-jose/test/jwks.test.mjs"] },
  ],
  after: [build],
  faults: [
    { name: "redirectに従う", edits: [{ file: JWKS, find: "{ method: 'GET', redirect: 'manual', headers: { accept: ACCEPT, 'accept-encoding': 'identity' }, signal }", replace: "{ method: 'GET', redirect: 'follow' as 'manual', headers: { accept: ACCEPT, 'accept-encoding': 'identity' }, signal }" }] },
    { name: "200以外も受け付ける（400未満）", edits: [{ file: JWKS, find: "if (res.status !== 200) throw new Failed('bad_status');", replace: "if (res.status >= 400) throw new Failed('bad_status');" }] },
    { name: "Content-Typeを検査しない", edits: [{ file: JWKS, find: "if (!acceptableType(res.headers.get('content-type'))) throw new Failed('bad_type');", replace: "" }] },
    { name: "charsetを検査しない", edits: [{ file: JWKS, find: "return params.every((p) => p === 'charset=utf-8' || p === 'charset=\"utf-8\"');", replace: "return params.length >= 0;" }] },
    { name: "読んだbytesの上限を外す", edits: [{ file: JWKS, find: "      if (total > maxBytes) throw new Failed('too_large');", replace: "      if (total < 0) throw new Failed('too_large');" }] },
    { name: "宣言されたContent-Lengthを検査しない", equivalent: "読んだbytesの上限が同じ応答を同じ`too_large`にする（宣言の検査は読む前に止めるだけ）", edits: [{ file: JWKS, find: "if (declared !== null && (!/^[0-9]{1,16}$/.test(declared.trim()) || Number(declared.trim()) > maxBytes)) throw new Failed('too_large');", replace: "void declared;" }] },
    { name: "締切を20倍にする", edits: [{ file: JWKS, find: "const signal = AbortSignal.timeout(timeoutMs);", replace: "const signal = AbortSignal.timeout(timeoutMs * 20);" }] },
    { name: "不正なUTF-8を置換文字にする", edits: [{ file: JWKS, find: "new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })", replace: "new TextDecoder('utf-8', { fatal: false, ignoreBOM: false })" }] },
    { name: "鍵の検査に通らない応答を成功として扱う", edits: [{ file: JWKS, find: "    if (made.status !== 'ok') throw new Failed('bad_key');\n    return { keySet: made.keySet };", replace: "    if (made.status !== 'ok') return { keySet: undefined as unknown as KeySet };\n    return { keySet: made.keySet };" }] },
    { name: "cooldownを守らない", edits: [{ file: JWKS, find: "if (c.attemptAt !== undefined && since(c.attemptAt, now) < cooldownMs) return;", replace: "" }] },
    { name: "同時の取り直しをまとめない", edits: [{ file: JWKS, find: "    if (c.pending !== undefined) return c.pending;\n", replace: "" }] },
    { name: "成功の時刻を更新しない", edits: [{ file: JWKS, find: "        c.successAt = now;\n", replace: "" }] },
    { name: "更新の失敗の後に古い鍵を使わない（maxStaleMsを無視）", edits: [{ file: JWKS, find: "since(c.successAt, now) < refreshAfterMs + maxStaleMs ? c.keySet", replace: "since(c.successAt, now) < refreshAfterMs ? c.keySet" }] },
    { name: "古い鍵を期限なしに使う", edits: [{ file: JWKS, find: "since(c.successAt, now) < refreshAfterMs + maxStaleMs ? c.keySet", replace: "true ? c.keySet" }] },
    { name: "鍵を求める前に失敗したtokenでも取り直す", edits: [{ file: JWKS, find: "const due = asked && (", replace: "const due = (asked || true) && (" }] },
    { name: "observeの例外を止めない", edits: [{ file: JWKS, find: "      try {\n        observe?.({ profileId: id, outcome: 'keySet' in r ? 'ok' : r.outcome });\n      } catch {\n        // A metric never breaks a verification.\n      }", replace: "      observe?.({ profileId: id, outcome: 'keySet' in r ? 'ok' : r.outcome });" }] },
    { name: "maxStaleMsの上限を48時間にする", edits: [{ file: JWKS, find: "maxStaleMs: [0, 86_400_000],", replace: "maxStaleMs: [0, 172_800_000]," }] },
  ],
};
