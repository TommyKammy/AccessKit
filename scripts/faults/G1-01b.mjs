// G1-01b (docs/measurements/G1-01b-jose-verify.md): faults in the verification entry of
// @accesskit-js/identity-jose (ADR-058 §2–§4, §5 "鍵の検査"; acceptance G01). The stage is the package's
// tests (synthetic keys and tokens). The package is TypeScript: the first stage builds it, and `after`
// builds the restored sources again.

const INDEX = "packages/identity-jose/src/index.ts";
const PROFILE = "packages/identity-jose/src/profile.ts";
const KEYS = "packages/identity-jose/src/keys.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/identity-jose"] };

export default {
  id: "G1-01b",
  record: "docs/measurements/G1-01b-jose-verify.md",
  stages: [
    build,
    { name: "verify.test", argv: ["node", "--test", "packages/identity-jose/test/verify.test.mjs"] },
  ],
  after: [build],
  faults: [
    { name: "expを必須にしない（requiredClaimsから外す）", edits: [{ file: INDEX, find: "requiredClaims: ['iss', 'aud', 'exp', 'sub'],", replace: "requiredClaims: ['iss', 'aud', 'sub']," }] },
    { name: "algを絞らない（自前の検査とjoseのalgorithmsの両方を外す）", edits: [
      { file: INDEX, find: "if (typeof alg !== 'string' || !(profile.algorithms as readonly string[]).includes(alg)) return rejected(profile.id, 'algorithm');", replace: "void alg;" },
      { file: INDEX, find: "      algorithms: [...profile.algorithms],\n", replace: "" },
    ] },
    { name: "鍵の取得先・critのヘッダーを拒否しない", edits: [{ file: INDEX, find: "const FORBIDDEN_HEADERS = ['jku', 'x5u', 'jwk', 'x5c', 'crit'];", replace: "const FORBIDDEN_HEADERS: string[] = [];" }] },
    { name: "未検証のissを見ずに最初のprofileを使う", edits: [{ file: INDEX, find: "const profile: TokenProfile | undefined = typeof iss === 'string' ? profiles.byIssuer(iss) : undefined;", replace: "const profile: TokenProfile | undefined = profiles.profiles[0];" }] },
    { name: "token全体の長さの上限を外す", edits: [{ file: INDEX, find: "token.length > MAX_TOKEN_LENGTH || ", replace: "" }] },
    { name: "typをjoseに渡さない（ID tokenが通る）", edits: [{ file: INDEX, find: "      ...('typ' in profile.tokenType ? { typ: profile.tokenType.typ } : {}),\n", replace: "" }] },
    { name: "用途のclaimを照合しない", edits: [{ file: INDEX, find: "if ('claim' in profile.tokenType && own(claims, profile.tokenType.claim) !== profile.tokenType.equals) return rejected(profile.id, 'token_type');", replace: "" }] },
    { name: "検証の時刻をjoseに渡さない（joseが時計を読む）", edits: [{ file: INDEX, find: "      currentDate: now,\n", replace: "" }] },
    { name: "時刻の許容差をjoseに渡さない", edits: [{ file: INDEX, find: "      clockTolerance: profile.clockToleranceSeconds,\n", replace: "" }] },
    { name: "subjectの長さを検査しない", edits: [{ file: INDEX, find: "subject.length === 0 || subject.length > MAX_SUBJECT_LENGTH", replace: "subject.length === 0" }] },
    { name: "結果にtokenのclaimを含める（role・tenantが出る）", edits: [{ file: INDEX, find: "return Object.freeze({ status: 'verified', profileId: profile.id, issuer: profile.issuer, subject });", replace: "return Object.freeze({ ...claims, status: 'verified', profileId: profile.id, issuer: profile.issuer, subject });" }] },
    { name: "profileのissuerの重複を許す（後のprofileが選ばれる）", edits: [{ file: PROFILE, find: "    unique(profiles.map((p) => p.issuer), '/issuer');\n", replace: "" }] },
    { name: "profileにHS256を許す", edits: [{ file: PROFILE, find: "Object.freeze(['RS256', 'PS256', 'ES256', 'EdDSA']);", replace: "Object.freeze(['RS256', 'PS256', 'ES256', 'EdDSA', 'HS256' as AccessTokenAlgorithm]);" }] },
    { name: "JWKSのURLにhttpを許す", edits: [{ file: PROFILE, find: "if ((url.protocol !== 'https:' && !loopbackHttp)", replace: "if ((!url.protocol.startsWith('http') && !loopbackHttp)" }] },
    { name: "秘密の成分を持つ鍵を拒否しない（成分を落として使う）", edits: [{ file: KEYS, find: "const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];", replace: "const PRIVATE_MEMBERS: string[] = [];" }] },
    { name: "kidの重複を許す", edits: [{ file: KEYS, find: "!KID.test(kid) || seen.has(kid)", replace: "!KID.test(kid)" }] },
    { name: "2048 bit未満のRSA鍵を使う", edits: [{ file: KEYS, find: "if (bits < 2048 || bits > 8192 || e !== 'AQAB') return undefined;", replace: "if (bits < 1024 || bits > 8192 || e !== 'AQAB') return undefined;" }] },
    { name: "useがsig以外の鍵を使う", edits: [{ file: KEYS, find: "  if (use !== undefined && use !== 'sig') return undefined;\n", replace: "" }] },
  ],
};
