// I3-04d (docs/measurements/I3-04d-list-presenter.md): faults in the list page's presenter (DOC-11):
// listPage's use of it (packages/plan-kysely/src/list.ts) and enforcement's listPresenterOf
// (packages/enforcement/src/list.ts). The sources are TypeScript: the first stage builds them, and
// `after` builds the restored sources again so dist does not keep the last fault. Each must fail the
// DB-free tests (enforcement's list.test.mjs, plan-kysely's list.test.mjs) or the PostgreSQL list tests
// (list.pg.mjs: the bytes against enforceRead, the revocation during the scan, the page's budget).

const PAGE = "packages/plan-kysely/src/list.ts";
const PRESENTER = "packages/enforcement/src/list.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/enforcement", "packages/plan-kysely"] };

export default {
  id: "I3-04d",
  record: "docs/measurements/I3-04d-list-presenter.md",
  stages: [
    build,
    { name: "enforcement.list.test", argv: ["node", "--test", "packages/enforcement/test/list.test.mjs"] },
    { name: "plan-kysely.list.test", argv: ["node", "--test", "packages/plan-kysely/test/list.test.mjs"] },
    { name: "list.pg", argv: ["node", "packages/plan-kysely/test/run-postgres.mjs", "--run", "packages/plan-kysely/test/list.pg.mjs"] },
  ],
  after: [build],
  faults: [
    // listPage (DOC-11 (a), (c), (e))
    { name: "presenterを必須にしない", edits: [{ file: PAGE, find: "if (typeof present !== 'function' || !Array.isArray(shownFields) || !shownFields.every(text)) throw new TypeError('presenter: { shownFields, present }');", replace: "" }] },
    { name: "項目にpresenterの答えでなく値をそのまま入れる", edits: [{ file: PAGE, find: "items.push(presented.item);", replace: "items.push(sourceOf(row, fields).values as Item);" }] },
    { name: "presenterの拒否でページを拒否しない", edits: [{ file: PAGE, find: "if ('refused' in presented) return { status: 'unavailable', reason: 'item_refused', row: index, reasonCode: presented.refused };", replace: "if ('refused' in presented) continue;" }] },
    { name: "拒否のコードを検査しない", edits: [{ file: PAGE, find: "typeof code === 'string' && REASON_CODE.test(code) ? code : 'INVALID_PRESENTATION'", replace: "String(code)" }] },
    { name: "itemのないdeliverを受ける", edits: [{ file: PAGE, find: "if (status === 'deliver' && Object.hasOwn(r, 'item'))", replace: "if (status === 'deliver')" }] },
    { name: "presenterをそれ自身のmethodとして呼ばない", edits: [{ file: PAGE, find: "await present.call(presenter, input);", replace: "await present(input);" }] },
    {
      name: "presenterを判定の後の確認の後に呼ぶ",
      edits: [
        { file: PAGE, find: "      const items: Item[] = [];\n", replace: "      const items: Item[] = [];\n      const later: (() => Promise<Presentation>)[] = [];\n" },
        { file: PAGE, find: "const presented = await presentRow({ decision: d, source: sourceOf(row, fields), row: index });", replace: "const presented = { item: undefined as unknown as Item } as Presentation; const input = { decision: d, source: sourceOf(row, fields), row: index }; later.push(() => presentRow(input));" },
        { file: PAGE, find: "      if (aborted()) return { status: 'unavailable', reason: 'aborted' };\n      const nextCursor = more", replace: "      for (const [i, f] of later.entries()) { const p = await f(); if ('refused' in p) return { status: 'unavailable', reason: 'item_refused', row: i, reasonCode: String(p.refused) }; items[i] = p.item; }\n      if (aborted()) return { status: 'unavailable', reason: 'aborted' };\n      const nextCursor = more" },
      ],
    },
    { name: "sourceの値を決定のfieldに限らない", edits: [{ file: PAGE, find: "source: sourceOf(row, fields), row: index", replace: "source: sourceOf(row, Object.keys(fieldColumns)), row: index" }] },
    { name: "sourceのversionを文字列にしない", edits: [{ file: PAGE, find: "version: versionOf(row[versionColumn]) as string,\n    values:", replace: "version: row[versionColumn] as string,\n    values:" }] },
    { name: "presentの後にsignalを確かめない", edits: [{ file: PAGE, find: "        if (aborted()) return { status: 'unavailable', reason: 'aborted' };\n        if ('refused' in presented)", replace: "        if ('refused' in presented)" }] },
    { name: "cursorの前にsignalを確かめない", edits: [{ file: PAGE, find: "      if (aborted()) return { status: 'unavailable', reason: 'aborted' };\n      const nextCursor = more", replace: "      const nextCursor = more" }] },
    { name: "cursorを作った後にsignalを確かめない", edits: [{ file: PAGE, find: "      if (aborted()) throw ABORTED_PAGE;\n", replace: "" }] },
    { name: "cursorの後の中止でrollbackしない", edits: [{ file: PAGE, find: "if (aborted()) throw ABORTED_PAGE;", replace: "if (aborted()) return { status: 'unavailable', reason: 'aborted' };" }] },
    { name: "commitの後にsignalを確かめない", edits: [{ file: PAGE, find: "return result.status === 'ok' && aborted() ? { status: 'unavailable', reason: 'aborted' } : result;", replace: "return result;" }] },
    { name: "隠した項目でのfilterを拒否しない", edits: [{ file: PAGE, find: "if (given.some((f) => !shown.has(allowed[f.name]!.field))) return { status: 'unsupported', reason: 'filter_not_shown' };", replace: "" }] },
    { name: "同じ名前のfilterを2度受ける", edits: [{ file: PAGE, find: "if (new Set(given.map((f) => f.name)).size !== given.length) return { status: 'unsupported', reason: 'filter' };", replace: "" }] },
    { name: "filterKeyの前にfilterを並べ替えない", edits: [{ file: PAGE, find: "given.sort((a, b) => (a.name < b.name ? -1 : 1));", replace: "" }] },
    // listPresenterOf (DOC-11 (b), (d))
    { name: "出力のDLPを通さない", edits: [{ file: PRESENTER, find: "      if (dlp === undefined) {\n        p = sealDraft(drafted.draft);", replace: "      if (dlp === undefined || dlp !== undefined) {\n        p = sealDraft(drafted.draft);" }] },
    { name: "DLPのblockで拒否しない", edits: [{ file: PRESENTER, find: "if (out.status === 'blocked') return refuse(out.reasonCode);", replace: "if (out.status === 'blocked') return Object.freeze({ status: 'deliver', item: undefined as unknown as ProtectedResponse });" }] },
    { name: "DLPの予算を行ごとに作る", edits: [{ file: PRESENTER, find: "await sealWithDlp(dlp, signal, drafted.draft, drafted.fields, budget);", replace: "await sealWithDlp(dlp, signal, drafted.draft, drafted.fields, newBudget());" }] },
    { name: "固定値のfieldもshownFieldsに入れる", edits: [{ file: PRESENTER, find: "Object.keys(schema.properties).filter((f) => !Object.hasOwn(schema.properties[f]!, 'const'))", replace: "Object.keys(schema.properties)" }] },
    { name: "封をした後にsignalを確かめない", edits: [{ file: PRESENTER, find: "      checkHalt(signal, true);\n", replace: "" }] },
    { name: "signalの中止をHOST_ERRORにする", edits: [{ file: PRESENTER, find: "return refuse(e instanceof Halt ? e.reasonCode : 'HOST_ERROR');", replace: "return refuse('HOST_ERROR');" }] },
    { name: "DLPのscannerを検査しない", edits: [{ file: PRESENTER, find: "const dlp = scannerOf(givenDlp, 'output', signal);", replace: "const dlp = givenDlp;" }] },
    { name: "保護の失敗で拒否しない", edits: [{ file: PRESENTER, find: "if (drafted.status !== 'draft') return refuse(drafted.reasonCode);", replace: "if (drafted.status !== 'draft') return Object.freeze({ status: 'deliver', item: undefined as unknown as ProtectedResponse });" }] },
  ],
};
