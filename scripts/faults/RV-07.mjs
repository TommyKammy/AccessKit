// RV-07 (docs/measurements/RV-07-jose-keys.md): faults in the fixes of DOC-17 R-10 and R-13's jwks.ts —
// an RSA modulus counted from its first non-zero bit, and a JWKS body read bounded by MAX_BODY_CHUNKS
// and by the deadline (each read races the signal).

const KEYS = "packages/identity-jose/src/keys.ts";
const JWKS = "packages/identity-jose/src/jwks.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/identity-jose"] };
const unit = { name: "jose.test", argv: ["node", "--test", "--test-timeout=30000", "packages/identity-jose/test/verify.test.mjs", "packages/identity-jose/test/jwks.test.mjs"] };

export default {
  id: "RV-07",
  record: "docs/measurements/RV-07-jose-keys.md",
  stages: [build, unit],
  after: [build],
  faults: [
    { name: "byte数×8で数える（直す前）", edits: [{ file: KEYS, find: "    const bits = uintBits(own(jwk, 'n'));", replace: "    const bits = b64urlBytes(own(jwk, 'n')) * 8;" }] },
    { name: "端数のbitも数える", edits: [{ file: KEYS, find: "    return Math.max(0, bytes * 8 - bit);", replace: "    return Math.max(0, text.length * 6 - bit);" }] },
    { name: "先頭の0の文字だけを除く", edits: [{ file: KEYS, find: "    const bit = i * 6 + (6 - Math.floor(Math.log2(value)) - 1);", replace: "    const bit = i * 6;" }] },
    { name: "chunkの数を限らない（直す前）", edits: [{ file: JWKS, find: "      if (++reads > MAX_BODY_CHUNKS) throw new Failed('too_large');\n", replace: "      ++reads;\n" }] },
    { name: "読取りを締切と競わせない（直す前）", edits: [{ file: JWKS, find: "      const { done, value } = await readWithin(reader, signal);", replace: "      const { done, value } = await reader.read();" }] },
    { name: "締切の失敗をnetworkにする", edits: [{ file: JWKS, find: "    onAbort = () => reject(new Failed('timeout'));", replace: "    onAbort = () => reject(new Failed('network'));" }] },
  ],
};
