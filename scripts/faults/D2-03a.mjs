// D2-03a (docs/measurements/D2-03a-dlp-eval.md): faults in the fixed detectors, the reference output
// profile and the evaluation. The only test stage is the evaluation (test/dlp/eval.test.mjs), not
// the detectors' own unit tests: each fault must be caught by the corpus gate (a miss, a partial
// range or a delivered value in the fixed group) or by the evaluation's own tests. The detectors are
// TypeScript: the first stage builds them, and `after` builds the restored sources again.

const EMAIL = "packages/dlp-detectors/src/email.ts";
const PHONE = "packages/dlp-detectors/src/phone.ts";
const SECRETLINT = "packages/dlp-secretlint/src/index.ts";
const SECRETLINT_PORT = "packages/dlp-secretlint/src/port.ts";
const PROFILE = "examples/reference-host/config/ticket-output.dlp.json";
const EVAL = "test/dlp/evaluate.mjs";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/dlp-detectors", "packages/dlp-secretlint"] };

export default {
  id: "D2-03a",
  record: "docs/measurements/D2-03a-dlp-eval.md",
  stages: [build, { name: "eval.test", argv: ["node", "--test", "test/dlp/eval.test.mjs"] }],
  after: [build],
  faults: [
    { name: "メール: 全角を畳まない", edits: [{ file: EMAIL, find: "const t = sameLength(text, widthFold(text));", replace: "const t = text;" }] },
    { name: "メール: local partに+を認めない", edits: [{ file: EMAIL, find: "&\\'*+-/=", replace: "&\\'*-/=" }] },
    { name: "メール: 最後のlabelを6文字までにする", edits: [{ file: EMAIL, find: "if (len < 2) return -1;", replace: "if (len < 2 || len > 6) return -1;" }] },
    { name: "メール: domainの末尾の.を除かない", edits: [{ file: EMAIL, find: "  while (end > from && (t.charCodeAt(end - 1) === 0x2e || t.charCodeAt(end - 1) === 0x2d)) end--;\n", replace: "" }] },
    { name: "電話: 全角を畳まない", edits: [{ file: PHONE, find: "  const w = widthFold(text);", replace: "  const w = text;" }] },
    { name: "電話: 長音記号をhyphenにしない", edits: [{ file: PHONE, find: "0x2212, 0x30fc, ", replace: "0x2212, " }] },
    { name: "電話: 波線をhyphenにしない", edits: [{ file: PHONE, find: "0xff70, 0x7e, 0x301c", replace: "0xff70, 0x301c" }] },
    { name: "電話: 前の(を候補に含めない（範囲が欠ける）", edits: [{ file: PHONE, find: "const start = plus || before === 0x28 ? first.start - 1 : first.start;", replace: "const start = plus ? first.start - 1 : first.start;" }] },
    { name: "電話: +を国際形式として扱わない", edits: [{ file: PHONE, find: "const plus = i === 0 && before === 0x2b;", replace: "const plus = false;" }] },
    { name: "電話: 区切りを1文字までにする", edits: [{ file: PHONE, find: "if (to - from < 1 || to - from > 3) return false;", replace: "if (to - from < 1 || to - from > 1) return false;" }] },
    { name: "秘密: GitHubの規則を外す", edits: [{ file: SECRETLINT, find: "'stripe', 'github', 'gitlab',", replace: "'stripe', 'gitlab'," }] },
    { name: "秘密: 範囲の終わりを1つ手前にする", edits: [{ file: SECRETLINT_PORT, find: "out.push([range[0] as number, range[1] as number]);", replace: "out.push([range[0] as number, (range[1] as number) - 1]);" }] },
    { name: "参照profile: 電話を許可にする", edits: [{ file: PROFILE, find: "\"contact.phone\": \"redact\"", replace: "\"contact.phone\": \"allow\"" }] },
    { name: "評価: 一部だけ覆う範囲を覆ったと数える", edits: [{ file: EVAL, find: "outcome: covers(over, x.start, x.end) ? 'covered' : 'partial'", replace: "outcome: 'covered'" }] },
    { name: "評価: redactの結果の漏れを数えない", edits: [{ file: EVAL, find: "if ((res.status === 'allow' || res.status === 'redact') && !covers(ranges, x.start, x.end)) {", replace: "if (res.status === 'allow' && !covers(ranges, x.start, x.end)) {" }] },
    { name: "評価: okでない答えを失敗にしない（L01）", edits: [{ file: EVAL, find: "        failures.push(`${c.id}: detector ${d.id} answered ${r?.status}`);\n", replace: "" }] },
  ],
};
