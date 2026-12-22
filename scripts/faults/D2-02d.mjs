// D2-02d (docs/measurements/D2-02d-secretlint-japanese.md): faults in the Secretlint adapter's lint
// copy (packages/dlp-secretlint/src/port.ts, index.ts; ADR-052 revision 2). The stages are the
// adapter's tests and the evaluation gate on the synthetic corpus (test/dlp/eval.test.mjs: a miss in
// the fixed group, which now holds tokens directly after a Japanese letter, fails it). The adapter is
// TypeScript: the first stage builds it, and `after` builds the restored source again.

const PORT = "packages/dlp-secretlint/src/port.ts";
const INDEX = "packages/dlp-secretlint/src/index.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/dlp-secretlint"] };

export default {
  id: "D2-02d",
  record: "docs/measurements/D2-02d-secretlint-japanese.md",
  stages: [
    build,
    { name: "secretlint.test", argv: ["node", "--test", "packages/dlp-secretlint/test/secretlint.test.mjs"] },
    { name: "eval:dlp", argv: ["node", "--test", "test/dlp/eval.test.mjs"] },
  ],
  after: [build],
  faults: [
    // RV-03 (DOC-17 R-03) lints the text too; the fault is now not linting the copy.
    { name: "写しを使わず本文をそのままlintする", edits: [{ file: PORT, find: "for (const linted of copy === text ? [text] : [text, copy]) {", replace: "for (const linted of [text]) {" }] },
    { name: "かな・カナだけを空白にする（漢字・ハングルなどは残す）", edits: [{ file: PORT, find: "const NON_ASCII_LETTER = /(?![A-Za-z])\\p{L}/gu;", replace: "const NON_ASCII_LETTER = /[\\p{Script=Hiragana}\\p{Script=Katakana}]/gu;" }] },
    { name: "ASCIIの文字も空白にする（規則の自前の境界を外す）", edits: [{ file: PORT, find: "const NON_ASCII_LETTER = /(?![A-Za-z])\\p{L}/gu;", replace: "const NON_ASCII_LETTER = /\\p{L}/gu;" }] },
    { name: "1文字を空白1つにする（サロゲートペアで長さが変わる）", edits: [{ file: PORT, find: "(m) => ' '.repeat(m.length)", replace: "() => ' '" }] },
    { name: "文字を消す（写しが短くなり、範囲がずれる）", edits: [{ file: PORT, find: "(m) => ' '.repeat(m.length)", replace: "() => ''" }] },
    { name: "Detectorの版を上げない（profileの固定が旧版のまま通る）", edits: [{ file: INDEX, find: "export const SECRETLINT_DETECTOR_VERSION = '3+secretlint.14.1.0';", replace: "export const SECRETLINT_DETECTOR_VERSION = '1+secretlint.14.1.0';" }] },
  ],
};
