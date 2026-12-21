// D2-03c (docs/measurements/D2-03c-dlp-stop-gate.md): faults in how a stopped detector is handled on
// the three paths of ADR-008 (必須・任意・不要): the scanner's combination and its checks of a
// detector's answer (packages/dlp/src/scan.ts), and the reference host's choice of a type's DLP
// (examples/reference-host/test/fixture-host.mjs). The only test stage is the stop-injection tests over the
// host's routes (examples/reference-host/test/dlp-stop.test.mjs), not the scanner's own unit tests:
// each fault must be caught there. The scanner is TypeScript: the first stage builds it, and `after`
// builds the restored source again.

const SCAN = "packages/dlp/src/scan.ts";
const HOST = "examples/reference-host/test/fixture-host.mjs";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/dlp"] };
const OK_EMPTY = "{ status: 'ok', findings: [], count: 0 }";

export default {
  id: "D2-03c",
  record: "docs/measurements/D2-03c-dlp-stop-gate.md",
  stages: [build, { name: "dlp-stop.test", argv: ["node", "--test", "examples/reference-host/test/dlp-stop.test.mjs"] }],
  after: [build],
  faults: [
    { name: "必須Detectorの失敗を任意に格下げする（skipして続ける）", edits: [{ file: SCAN, find: "if (bound.some((b, i) => b.spec.required && outcomes[i]!.status !== 'ok')) return blocked('DETECTOR_FAILED');", replace: "if (bound.some((b, i) => false && b.spec.required && outcomes[i]!.status !== 'ok')) return blocked('DETECTOR_FAILED');" }] },
    { name: "unsupportedを検出ゼロとして扱う", edits: [{ file: SCAN, find: "      return fail(status as DetectorStatus);", replace: `      return status === 'unsupported' ? ${OK_EMPTY} : fail(status as DetectorStatus);` }] },
    { name: "同期に投げたDetectorを検出ゼロとして扱う", edits: [{ file: SCAN, find: "          } catch {\n            outcomes[i] = { status: 'error', findings: [], count: 0 };", replace: `          } catch {\n            outcomes[i] = ${OK_EMPTY};` }] },
    { name: "rejectしたDetectorを検出ゼロとして扱う", edits: [{ file: SCAN, find: "          } else if ('thrown' in settled) {\n            outcomes[i] = { status: 'error', findings: [], count: 0 };", replace: `          } else if ('thrown' in settled) {\n            outcomes[i] = ${OK_EMPTY};` }] },
    { name: "形の違う答え（findingsが配列でない）を検出ゼロとして扱う", edits: [{ file: SCAN, find: "if (!Array.isArray(list) || Object.getPrototypeOf(list) !== Array.prototype) return fail('invalid');", replace: `if (!Array.isArray(list) || Object.getPrototypeOf(list) !== Array.prototype) return ${OK_EMPTY};` }] },
    { name: "任意Detectorの失敗もblockにする", edits: [{ file: SCAN, find: "if (bound.some((b, i) => b.spec.required && outcomes[i]!.status !== 'ok')) return blocked('DETECTOR_FAILED');", replace: "if (bound.some((b, i) => outcomes[i]!.status !== 'ok')) return blocked('DETECTOR_FAILED');" }] },
    { name: "任意Detectorのskipを証跡に残さない", edits: [{ file: SCAN, find: "skipped: Object.freeze(bound.filter((b, i) => !b.spec.required && outcomes[i]!.status !== 'ok').map((b) => b.spec.id)),", replace: "skipped: Object.freeze([] as string[])," }] },
    { name: "DLPのない型（Project）の読取りに、最初の型（Ticket）のDLPを使う", edits: [{ file: HOST, find: "      dlp: resource.dlp?.output,\n      // The SQL lookup", replace: "      dlp: (resource.dlp ?? served[0].dlp)?.output,\n      // The SQL lookup" }] },
  ],
};
