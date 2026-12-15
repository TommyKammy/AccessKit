// I3-02d (docs/measurements/I3-02d-observation-summary.md §3): faults in the aggregation of the shadow
// observation. observation.test.mjs runs first; shadow.pg.mjs only when it passes.

export default {
  id: "I3-02d",
  record: "docs/measurements/I3-02d-observation-summary.md",
  stages: [
    { name: "observation.test", argv: ["node", "--test", "packages/plan-kysely/test/observation.test.mjs"] },
    { name: "shadow.pg", argv: ["node", "packages/plan-kysely/test/run-postgres.mjs", "--run", "packages/plan-kysely/test/shadow.pg.mjs"] },
  ],
  faults: [
    {
      name: "既存ホストのerrorをerrorと数えない",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "if (accesskit === 'error' || host === 'error') return 'error';", replace: "if (accesskit === 'error') return 'error';" },
      ],
    },
    {
      name: "fieldの差異をhost_onlyと数える",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "return entry.fields !== null && typeof entry.fields === 'object' ? 'fields' : 'invalid';", replace: "return 'host_only';" },
      ],
    },
    {
      name: "区間の始まりの累積を引かない",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "for (const k of COUNTERS) counts[p][k] += Math.max(0, end.counts[p][k] - b.counts[p][k]);", replace: "for (const k of COUNTERS) counts[p][k] += end.counts[p][k];" },
      ],
    },
    {
      name: "番号の欠けを見ない",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "if (seqs.length !== hi - lo + 1) problem('missing_exports', instance);", replace: "" },
      ],
    },
    {
      name: "finalでない最後の出力を閉じたとみなす",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "if (!end.final && !list.some((s) => at(s) > t)) problem('not_closed', instance);", replace: "" },
      ],
    },
    {
      name: "始まりの欠けを見ない",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "if (base === undefined && list[0].seq !== 0) problem('missing_start', instance);", replace: "" },
      ],
    },
    {
      name: "累積の減少を見ない",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "for (const p of PATHS) for (const k of COUNTERS) if (span[i].counts[p][k] < span[i - 1].counts[p][k]) problem('counter_reset', instance, `${p}.${k}`);", replace: "" },
      ],
    },
    {
      name: "配送の未完了を欠損にしない",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "for (const p of PATHS) if (counts[p].pendingRecords > 0) problem('pending_records', undefined, p);", replace: "" },
      ],
    },
    {
      name: "error・plan_mismatchも説明で済ませる",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "const e = UNEXPLAINABLE.has(d.kind) ? undefined : explained(d);", replace: "const e = explained(d);" },
      ],
    },
    {
      name: "標本を出力の後に消さない",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "      samples.clear();\n", replace: "" },
      ],
    },
    {
      name: "同じ番号の違う出力を後勝ちにする",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "if (prior !== undefined && !sameSnapshot(prior, s)) problem('conflicting_snapshot', s.instance, `seq ${s.seq}`);\n    else list.set(s.seq, s);", replace: "list.set(s.seq, s);" },
      ],
    },
    {
      name: "出力の止まったインスタンスを見ない",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "        if (!last.final) problem('silent', instance);\n", replace: "" },
      ],
    },
    {
      name: "時計の逆行を見ない",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "for (let i = 1; i < list.length; i++) if (Date.parse(list[i].at) < Date.parse(list[i - 1].at)) problem('clock_order', instance);", replace: "" },
      ],
    },
    {
      name: "不正な出力を受け入れる",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "  if (s === null || typeof s !== 'object' || s.version !== VERSION", replace: "  if (s === null || typeof s !== 'object' || false" },
      ],
    },
    {
      name: "説明の照合に段階を使わない",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "(e.mode === undefined || e.mode === d.mode)", replace: "true" },
      ],
    },
    {
      name: "名前のない記録をinvalidにしない",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "        if (Object.values(d).includes('invalid')) d.kind = 'invalid';\n", replace: "" },
      ],
    },
    {
      name: "出力がすべて区間の後のインスタンスを除く（PR #48のレビュー）",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "if (list[0].seq !== 0) problem('missing_start', instance);", replace: "void 0;" },
      ],
    },
    {
      name: "読むと例外になる記録を数えない（同）",
      edits: [
        { file: "packages/plan-kysely/test/observation.mjs", find: "        d = { mode: 'invalid', path: 'invalid', kind: 'invalid', resourceType: 'invalid', action: 'invalid' };\n        id = undefined;\n", replace: "        return;\n" },
      ],
    },
  ],
};
