// RV-02 (docs/measurements/RV-02-upstream-stale.md): faults in the fix of DOC-17 R-05 — facade
// readRoute plans an upstream read before the call, refreshes a stale principal first, and refuses
// whatever is still not ok (no refresh, nothing back, a throw, another shape, a refused principal).

const READ = "packages/gateway/src/facade/read.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/gateway"] };
const test = (name, ...files) => ({ name, argv: ["node", "--test", "--test-timeout=30000", ...files] });

export default {
  id: "RV-02",
  record: "docs/measurements/RV-02-upstream-stale.md",
  stages: [
    build,
    test("facade.test", "packages/gateway/test/facade-read.test.mjs"),
    test("host.test", "examples/reference-host/test/upstream.test.mjs"),
  ],
  after: [build],
  faults: [
    { name: "呼ぶ前の計画でSTALE_CONTEXTを素通しする", edits: [{ file: READ, find: "      if (plan.status !== 'ok') {\n        use = 'refused_before_call';", replace: "      if (plan.status !== 'ok' && !(plan.status === 'deny' && plan.reasonCode === 'STALE_CONTEXT')) {\n        use = 'refused_before_call';" }] },
    { name: "呼ぶ前に主体を更新しない", edits: [{ file: READ, find: "      if (first.status === 'deny' && first.reasonCode === 'STALE_CONTEXT') {", replace: "      if ((first.status as string) === 'never') {" }] },
    { name: "更新した主体をenforceReadに渡さない", edits: [{ file: READ, find: "      principal: subject.principal,\n      expectedAccessEpoch: subject.expectedAccessEpoch,", replace: "      principal: setup.principal,\n      expectedAccessEpoch: setup.expectedAccessEpoch," }] },
    { name: "更新の答えのepochを確かめない", edits: [
      { file: READ, find: "    if (typeof principal !== 'object' || principal === null || typeof expectedAccessEpoch !== 'string') return undefined;\n", replace: "    if (typeof principal !== 'object' || principal === null) return undefined;\n" },
      { file: READ, find: "    return { principal: principal as PrincipalSnapshot, expectedAccessEpoch };", replace: "    return { principal: principal as PrincipalSnapshot, expectedAccessEpoch: expectedAccessEpoch as string };" },
    ] },
    // RV-02's re-check (M-01..M-03)
    { name: "更新の答えのprincipalがnullでも受け取る", edits: [{ file: READ, find: "    if (typeof principal !== 'object' || principal === null || typeof expectedAccessEpoch", replace: "    if (typeof principal !== 'object' || typeof expectedAccessEpoch" }] },
    {
      name: "更新の答えがnullでも受け取る",
      edits: [{ file: READ, find: "    if (typeof v !== 'object' || v === null) return undefined;", replace: "    if (typeof v !== 'object') return undefined;" }],
      equivalent: "nullの分割代入はTypeErrorを投げ、subjectOfのcatchがundefinedにする（M-02の直しで、読み出しもtryの中）。更新できなかったのと同じで、計画はSTALE_CONTEXTのまま呼ばずに404",
    },
    { name: "更新の例外（getterを含む）を捕まえない", edits: [{ file: READ, find: "  } catch {\n    return undefined;\n  } finally {\n    signal.removeEventListener('abort', onAbort);", replace: "  } finally {\n    signal.removeEventListener('abort', onAbort);" }] },
    { name: "締切の後にも更新を呼ぶ", edits: [{ file: READ, find: "  if (signal.aborted) return undefined;\n  let onAbort", replace: "  let onAbort" }] },
    { name: "更新をsignalと競わせない", edits: [{ file: READ, find: "    const v = await Promise.race([late, ended]);", replace: "    const v = await late;" }] },
    { name: "upstreamでない読込みも呼ぶ前に更新する", edits: [{ file: READ, find: "    if (setup.upstream !== undefined && refresh !== undefined) {", replace: "    if (refresh !== undefined) {" }] },
  ],
};
