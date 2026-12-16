// D2-03b (docs/measurements/D2-03b-dlp-budget.md): faults in the scanner's deadline and listener
// handling (packages/dlp/src/scan.ts; L04, ADR-008, ADR-049). The only test stage is the deadline
// tests with real AbortSignals (test/dlp/deadline.test.mjs), not the scanner's own unit tests: each
// fault must be caught there. The scanner is TypeScript: the first stage builds it, and `after`
// builds the restored source again.

const SCAN = "packages/dlp/src/scan.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/dlp"] };

export default {
  id: "D2-03b",
  record: "docs/measurements/D2-03b-dlp-budget.md",
  stages: [build, { name: "deadline.test", argv: ["node", "--test", "test/dlp/deadline.test.mjs"] }],
  after: [build],
  faults: [
    { name: "答えたDetectorのlistenerを外さない", edits: [{ file: SCAN, find: "      signal.removeEventListener('abort', onAbort);\n", replace: "" }] },
    { name: "abortのlistenerを一度きりにしない（中断の後に残る）", edits: [{ file: SCAN, find: "signal.addEventListener('abort', onAbort, { once: true });", replace: "signal.addEventListener('abort', onAbort);" }] },
    { name: "中断を待たない（止まったDetectorを待ち続ける）", edits: [{ file: SCAN, find: "    signal.addEventListener('abort', onAbort, { once: true });\n", replace: "" }] },
    { name: "締切を取消しとして扱う（blockでなくaborted）", edits: [{ file: SCAN, find: "(r as { name?: unknown }).name === 'TimeoutError' ? 'timeout' : 'cancel'", replace: "(r as { name?: unknown }).name === 'TimeoutError' ? 'cancel' : 'cancel'" }] },
    { name: "任意Detectorの締切もblockにする", edits: [{ file: SCAN, find: "if (bound.some((b, i) => b.spec.required && outcomes[i]!.status !== 'ok')) return blocked('DETECTOR_FAILED');", replace: "if (bound.some((b, i) => outcomes[i]!.status !== 'ok')) return blocked('DETECTOR_FAILED');" }] },
  ],
};
