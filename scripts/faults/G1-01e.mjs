// G1-01e (docs/measurements/G1-01e-jwks-identity.md): faults in the JWKS fetch's encoding rule
// (@accesskit-js/identity-jose/jwks, ADR-058 §5 and its amendment DOC-14, option A): the request's
// Accept-Encoding: identity, and refusing any Content-Encoding but identity before the body is read.
// The stage is the JWKS tests over loopback HTTP. The package is TypeScript: the first stage builds it,
// and `after` builds the restored sources.

const JWKS = "packages/identity-jose/src/jwks.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/identity-jose"] };

export default {
  id: "G1-01e",
  record: "docs/measurements/G1-01e-jwks-identity.md",
  stages: [
    build,
    { name: "jwks.test", argv: ["node", "--test", "packages/identity-jose/test/jwks.test.mjs"] },
  ],
  after: [build],
  faults: [
    { name: "Accept-Encodingを送らない", edits: [{ file: JWKS, find: "headers: { accept: ACCEPT, 'accept-encoding': 'identity' }, signal }", replace: "headers: { accept: ACCEPT }, signal }" }] },
    { name: "Content-Encodingを検査しない", edits: [{ file: JWKS, find: "    if (!identityEncoding(res.headers.get('content-encoding'))) throw new Failed('encoding');\n", replace: "" }] },
    { name: "fetchが展開する圧縮を受ける", edits: [{ file: JWKS, find: "  return value === null || value.trim().toLowerCase() === 'identity';", replace: "  return value === null || ['identity', 'gzip', 'x-gzip', 'deflate', 'br'].includes(value.trim().toLowerCase());" }] },
    { name: "知らないContent-Encodingを受ける", edits: [{ file: JWKS, find: "  return value === null || value.trim().toLowerCase() === 'identity';", replace: "  return value === null || !['gzip', 'x-gzip', 'deflate', 'br', 'zstd'].some((e) => value.toLowerCase().includes(e));" }] },
    { name: "identityの大文字と空白を受けない", edits: [{ file: JWKS, find: "  return value === null || value.trim().toLowerCase() === 'identity';", replace: "  return value === null || value === 'identity';" }] },
    { name: "本文を読んでからencodingを検査する", edits: [
      { file: JWKS, find: "    if (!identityEncoding(res.headers.get('content-encoding'))) throw new Failed('encoding');\n", replace: "" },
      { file: JWKS, find: "    const bytes = await bodyOf(res, maxBytes, signal);\n", replace: "    const bytes = await bodyOf(res, maxBytes, signal);\n    if (!identityEncoding(res.headers.get('content-encoding'))) throw new Failed('encoding');\n" },
    ] },
    { name: "encodingの失敗をbad_typeとして観測する", edits: [{ file: JWKS, find: "throw new Failed('encoding');", replace: "throw new Failed('bad_type');" }] },
  ],
};
