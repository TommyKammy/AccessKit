// G1-01d (docs/measurements/G1-01d-verify-signal.md): faults in the caller's signal of
// JwksVerifier.verify and in giving up a JWKS body (@accesskit-js/identity-jose/jwks, ADR-058 §5), and in
// the gateway's Bearer authentication passing the request's signal (@accesskit-js/gateway, ADR-059 §7).
// The stages are the JWKS tests over loopback HTTP and the gateway's Bearer tests over loopback HTTP.
// Both packages are TypeScript: the first stage builds them, and `after` builds the restored sources.

const JWKS = "packages/identity-jose/src/jwks.ts";
const BEARER = "packages/gateway/src/bearer.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/identity-jose", "packages/gateway"] };

export default {
  id: "G1-01d",
  record: "docs/measurements/G1-01d-verify-signal.md",
  stages: [
    build,
    { name: "jwks.test", argv: ["node", "--test", "packages/identity-jose/test/jwks.test.mjs"] },
    { name: "bearer.test", argv: ["node", "--test", "packages/gateway/test/bearer.test.mjs"] },
  ],
  after: [build],
  faults: [
    // The caller's signal
    { name: "verifyがsignalを無視する", edits: [{ file: JWKS, find: "waitUnlessAborted(refetch(first.profileId, c, t), signal)", replace: "waitUnlessAborted(refetch(first.profileId, c, t), undefined)" }] },
    { name: "abort済みの呼び手も取得を始める", edits: [{ file: JWKS, find: "      if (signal?.aborted === true) return unavailable;\n", replace: "" }] },
    { name: "待ちの終わりにlistenerを外さない", edits: [{ file: JWKS, find: "      () => { signal.removeEventListener('abort', onAbort); resolve(true); },", replace: "      () => { resolve(true); }," }] },
    { name: "最初の呼び手のsignalで共有の取得を止める", edits: [
      { file: JWKS, find: "const signal = AbortSignal.timeout(timeoutMs);", replace: "const signal = callerSignal === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([AbortSignal.timeout(timeoutMs), callerSignal]);" },
      { file: JWKS, find: "/** One attempt: the key set of the profile, or the outcome of the failure. */", replace: "let callerSignal: AbortSignal | undefined;\n/** One attempt: the key set of the profile, or the outcome of the failure. */" },
      { file: JWKS, find: "      const before = c.keySet;\n", replace: "      const before = c.keySet;\n      callerSignal = signal;\n" },
    ] },
    { name: "signalの型を検査しない", edits: [{ file: JWKS, find: "      if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');\n", replace: "" }] },
    // Giving up a body
    { name: "bodyOfがreaderを手放さない", edits: [{ file: JWKS, find: "  } finally {\n    reader.releaseLock();\n  }", replace: "  } finally {\n    void reader;\n  }" }] },
    { name: "bodyOfが例外でcancelしない", equivalent: "readerを手放した後、fetchKeySetのcatchが同じstreamをcancelする", edits: [{ file: JWKS, find: "    void reader.cancel().catch(() => undefined);\n    throw e;", replace: "    throw e;" }] },
    { name: "bodyOfもfetchKeySetもcancelしない", edits: [{ file: JWKS, find: "    void reader.cancel().catch(() => undefined);\n    throw e;", replace: "    throw e;" }, { file: JWKS, find: "    void res.body?.cancel().catch(() => undefined);\n", replace: "" }] },
    { name: "bytesでないchunkを数える", edits: [{ file: JWKS, find: "      if (!(value instanceof Uint8Array)) throw new Failed('network');\n", replace: "" }] },
    // The gateway's Bearer authentication
    { name: "Bearerがverifyにsignalを渡さない", edits: [{ file: BEARER, find: "await verify(token, time, signal);", replace: "await verify(token, time, undefined as unknown as AbortSignal);" }] },
  ],
};
