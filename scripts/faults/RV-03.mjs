// RV-03 (docs/measurements/RV-03-secretlint-non-ascii.md): faults in the fix of DOC-17 R-03 — the
// Secretlint adapter lints the text and its lint copy (when they differ) and reports the union of
// their ranges, each once and in order; any wrong answer or throw of either lint, or an abort between
// them, ends the detection; the detector's version is 3.

const PORT = "packages/dlp-secretlint/src/port.ts";
const INDEX = "packages/dlp-secretlint/src/index.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/dlp-secretlint"] };
const test = (name, ...files) => ({ name, argv: ["node", "--test", "--test-timeout=120000", ...files] });

export default {
  id: "RV-03",
  record: "docs/measurements/RV-03-secretlint-non-ascii.md",
  stages: [build, test("secretlint.test", "packages/dlp-secretlint/test/secretlint.test.mjs")],
  after: [build],
  faults: [
    { name: "写しだけをlintする（直す前）", edits: [{ file: PORT, find: "for (const linted of copy === text ? [text] : [text, copy]) {", replace: "for (const linted of [copy]) {" }] },
    { name: "原文だけをlintする", edits: [{ file: PORT, find: "for (const linted of copy === text ? [text] : [text, copy]) {", replace: "for (const linted of [text]) {" }] },
    { name: "写しが原文と同じでも2回lintする", edits: [{ file: PORT, find: "for (const linted of copy === text ? [text] : [text, copy]) {", replace: "for (const linted of [text, copy]) {" }] },
    { name: "2つのlintの間でsignalを見ない", edits: [{ file: PORT, find: "        if (aborted(signal)) return { status: 'timeout', code: 'ABORTED' };\n        const ranges = rangesOf(text, result, rules);", replace: "        const ranges = rangesOf(text, result, rules);" }] },
    { name: "片方の答えの誤りを飛ばす", edits: [{ file: PORT, find: "        if (typeof ranges === 'string') return { status: 'error', code: ranges };", replace: "        if (typeof ranges === 'string') continue;" }] },
    { name: "同じ範囲を2度報告する", edits: [{ file: PORT, find: "        for (const r of ranges) seen.set(`${r[0]}:${r[1]}`, r);", replace: "        for (const r of ranges) seen.set(String(seen.size), r);" }] },
    { name: "範囲を並べない", edits: [{ file: PORT, find: "      const union = [...seen.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);", replace: "      const union = [...seen.values()];" }] },
    // RV-03's re-check (M-03)
    { name: "写しの範囲を写しに対して確かめる", edits: [{ file: PORT, find: "        const ranges = rangesOf(text, result, rules);", replace: "        const ranges = rangesOf(linted, result, rules);" }] },
    { name: "lintの例外を握りつぶす", edits: [{ file: PORT, find: "        } catch {\n          return { status: 'error', code: 'LIBRARY_ERROR' };\n        }", replace: "        } catch {\n          continue;\n        }" }] },
    { name: "Detectorの版を3に上げない", edits: [{ file: INDEX, find: "export const SECRETLINT_DETECTOR_VERSION = '3+secretlint.14.1.0';", replace: "export const SECRETLINT_DETECTOR_VERSION = '2+secretlint.14.1.0';" }] },
  ],
};
