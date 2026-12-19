// G1-03d (docs/measurements/G1-03d-write-route.md): faults in @accesskit/facade's writeRoute (contracts/11
// §4's body, the operation's receipt and replay, the commit's closed outcomes, the answer table, the
// second decision after a stale or denied transaction; ADR-060 §3, ADR-040, ADR-041), the Gateway's
// closing of the connection after a body it did not read, and the reference host's PATCH on the Gateway
// (§7). The packages are TypeScript: the first stage builds them, and `after` builds the restored
// sources. --test-timeout makes a fault that leaves a request waiting fail in seconds.

const GW = "packages/gateway/src/index.ts";
const WRITE = "packages/facade/src/write.ts";
const HOST = "examples/reference-host/src/host.mjs";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/gateway", "packages/facade"] };
const test = (name, ...files) => ({ name, argv: ["node", "--test", "--test-timeout=30000", ...files] });

export default {
  id: "G1-03d",
  record: "docs/measurements/G1-03d-write-route.md",
  stages: [
    build,
    test("facade.test", "packages/facade/test/write.test.mjs"),
    test("host.test", "examples/reference-host/test/gateway-write.test.mjs", "examples/reference-host/test/write.test.mjs", "examples/reference-host/test/operation.test.mjs", "examples/reference-host/test/dlp.test.mjs", "examples/reference-host/test/shadow.test.mjs", "examples/reference-host/test/audit.test.mjs"),
  ],
  after: [build],
  faults: [
    // The body (contracts/11 §4)
    { name: "本文の余分な項目を通す", edits: [{ file: WRITE, find: "Object.keys(body).length !== BODY_KEYS.length || ", replace: "" }] },
    { name: "operationIdの形を確かめない", edits: [{ file: WRITE, find: "if (typeof operationId !== 'string' || !OPAQUE.test(operationId) || ", replace: "if (typeof operationId !== 'string' || " }] },
    { name: "patchが物でなくても通す", edits: [{ file: WRITE, find: " || !isPlainObject(patch)) {\n      return error(400, 'bad_request');", replace: ") {\n      return error(400, 'bad_request');" }] },
    // The setup (INV-11; I07; ADR-041 §4)
    { name: "prepareの必須の関数を確かめない", edits: [{ file: WRITE, find: "  for (const f of [load, commit, finalCheck, prior, visible]) if (!isFn(f)) return undefined;\n", replace: "" }] },
    { name: "prepareの例外を404にする", edits: [{ file: WRITE, find: "        given = await prepare.call(options, request(attempt));\n      } catch {\n        throw HOST_ERROR;", replace: "        given = await prepare.call(options, request(attempt));\n      } catch {\n        return undefined;" }] },
    // The operation committed already (I07; ADR-041)
    { name: "先に操作を探さない", edits: [{ file: WRITE, find: "    if (first !== undefined) return replay(setup, first, 'prior');\n", replace: "" }] },
    { name: "異なる内容の同じ操作を再生する", edits: [{ file: WRITE, find: "  if (v.status === 'conflict') return { status: 'conflict' };\n", replace: "  if (v.status === 'conflict') return undefined;\n" }] },
    { name: "再生で受領を見せてよいか確かめない", edits: [{ file: WRITE, find: "      if ((await call(() => s.visible())) !== true) return hidden();\n      if (prior.status === 'conflict')", replace: "      if (prior.status === 'conflict')" }] },
    { name: "再生の項目を読んだ後に見せてよいか確かめ直さない", edits: [{ file: WRITE, find: "      if (!shown) return hidden(read.evidence);\n", replace: "" }] },
    { name: "再生で項目を渡さないとき受領の可視性を尋ね直さない", edits: [{ file: WRITE, find: "      if (read.status !== 'deliver' || shown === undefined) shown =", replace: "      if (shown === undefined) shown =" }] },
    { name: "再生の項目の最終の検査の後に受領の可視性を尋ねる", edits: [{ file: WRITE, find: "          shown = (await s.visible()) === true;\n          return shown ? s.finalCheck(c) : false;", replace: "          return s.finalCheck(c);" }] },
    { name: "再生の項目を再認可せずに返す", edits: [{ file: WRITE, find: "      if (read.status !== 'deliver' || etag === undefined) return finish(s, 200, { status: 200, bytes: receiptBytes(prior.receipt) }, done);", replace: "      if (read.status !== 'deliver' || etag === undefined) {\n        const row = await s.load({ signal }) as { values?: unknown };\n        return finish(s, 200, { status: 200, bytes: encoder.encode(JSON.stringify({ receipt: prior.receipt, item: row?.values })) }, done);\n      }" }] },
    { name: "拒否の後に操作を探し直さない", edits: [{ file: WRITE, find: "      if (late !== undefined) return replay(s, late, 'late');\n", replace: "" }] },
    { name: "重複の受領を再生せず200の受領だけにする", edits: [{ file: WRITE, find: "        if (why.reason === 'duplicate') return replay(s, { status: 'replay', receipt: why.receipt }, 'commit');", replace: "        if (why.reason === 'duplicate') return finish(s, 200, { status: 200, bytes: receiptBytes(why.receipt) });" }] },
    // The commit's outcomes and the answer table (ADR-040)
    { name: "commitの結果の形を確かめない", edits: [{ file: WRITE, find: "          if (out === undefined) throw BAD_COMMIT;\n", replace: "          if (out === undefined) return { status: 'committed', after: undefined };\n" }] },
    { name: "受領のないcommittedを受ける", edits: [{ file: WRITE, find: "  if (v.status === 'committed') return isJsonObject(v.receipt) ? (v as WriteCommit) : undefined;", replace: "  if (v.status === 'committed') return v as WriteCommit;" }] },
    { name: "commit後に受領を見せてよいか確かめない", edits: [{ file: WRITE, find: "        if (!shown) return finish(s, 404, error(404, 'not_found'), { withheld: true });\n", replace: "" }] },
    { name: "応答を渡さないとき受領の可視性を尋ね直さない", edits: [{ file: WRITE, find: "        if (r.response === undefined || shown === undefined) shown =", replace: "        if (shown === undefined) shown =" }] },
    { name: "応答の最終の検査の後に受領の可視性を尋ねる", edits: [{ file: WRITE, find: "            shown = (await s.visible()) === true;\n            return shown ? s.finalCheck(c) : false;", replace: "            return s.finalCheck(c);" }] },
    { name: "応答のETagを決定でなく読んだ版にする", edits: [{ file: WRITE, find: "        const etag = r.evidence.response?.decision?.resourceVersion;", replace: "        const etag = r.evidence.decision?.resourceVersion;" }] },
    { name: "staleで決め直さない", edits: [{ file: WRITE, find: "        if ((why.reason === 'stale' || why.reason === 'denied') && attempt === 1) continue;", replace: "        if (why.reason === 'denied' && attempt === 1) continue;" }] },
    { name: "決め直しで古い準備を使う", edits: [{ file: WRITE, find: "        if (again === undefined) return finish(setup, 404, error(404, 'not_found'));\n        setup = again;", replace: "        if (again === undefined) return finish(setup, 404, error(404, 'not_found'));" }] },
    { name: "operation_conflictを見せてよいか確かめない", edits: [{ file: WRITE, find: "          return (await call(() => s.visible())) === true ? finish(s, 409, error(409, 'operation_conflict')) : finish(s, 404, error(404, 'not_found'));", replace: "          return finish(s, 409, error(409, 'operation_conflict'));" }] },
    { name: "version_conflictを404にする", edits: [{ file: WRITE, find: "return why.reason === 'version_conflict' ? finish(s, 409, error(409, 'version_conflict'))", replace: "return why.reason === 'version_conflict' ? finish(s, 404, error(404, 'not_found'))" }] },
    { name: "commit_unknownを404にする", edits: [{ file: WRITE, find: "      if (r.status === 'commit_unknown') return finish(s, 503, error(503, 'unavailable'));", replace: "      if (r.status === 'commit_unknown') return finish(s, 404, error(404, 'not_found'));" }] },
    { name: "入力DLPの拒否を確かめずに400にする", edits: [{ file: WRITE, find: "          : dlpStage && !(await stillStands(s, r.evidence, signal)) ? 404\n", replace: "" }] },
    { name: "confirmのtrue以外の値を認める", edits: [{ file: WRITE, find: "signal }))) === true;\n  } catch {\n    return false;", replace: "signal }))) !== false;\n  } catch {\n    return false;" }] },
    { name: "validateの拒否を404にする", edits: [{ file: WRITE, find: "const status: 400 | 404 | 500 | 503 = validated !== undefined ? (validated ? 400 : 404)", replace: "const status: 400 | 404 | 500 | 503 = validated !== undefined ? 404" }] },
    // The Gateway: a body it did not read closes the connection
    { name: "本文の期限切れで接続を閉じない", edits: [{ file: GW, find: "      if (read.status === 'aborted') return failure(503, id, CLOSE);\n      if (read.status === 'too_large')", replace: "      if (read.status === 'aborted') return failure(503, id);\n      if (read.status === 'too_large')" }] },
    // The reference host (§7)
    { name: "チケットのPATCHをGatewayに置かない", edits: [{ file: HOST, find: "      ...(resource?.update === undefined ? [] : [writeRoute({", replace: "      ...(true ? [] : [writeRoute({" }] },
    {
      name: "旧入口もチケットのPATCHに答える",
      equivalent: "振り分けが、/v1/tickets/で始まる要求をすべての方式でGatewayへ送るので、旧入口のこの行には届かない（防御の二重化。G1-02dのGETと同じ）",
      edits: [{ file: HOST, find: "        if (resource === gatewayResource) return notFound(); // G1-03d: nor to the Gateway's PATCH\n", replace: "" }],
    },
    {
      name: "決め直しで主体を読み直さない",
      equivalent: "2回目のsetupの期待するepochはディレクトリの今の値（epochOf）なので、古いsnapshotはenforceWriteの認可でSTALE_CONTEXTになり、refreshPrincipalで読み直される。主体がいなければその読み直しで拒否され、答えは同じ404（ログが no_principal でなく refused になるだけ）",
      edits: [{ file: HOST, find: "      if (attempt === 2 && caller.refresh() === undefined) {", replace: "      if (attempt === 2 && caller.snapshot === undefined) {" }],
    },
    { name: "操作の指紋で内容を比べない", edits: [{ file: HOST, find: "          return p.fingerprint === operation.fingerprint && p.purpose === operation.purpose ? { status: 'replay', receipt: receiptOf(p) } : { status: 'conflict' };", replace: "          return { status: 'replay', receipt: receiptOf(p) };" }] },
    { name: "取引の再確認で方針の版を確かめない", edits: [{ file: HOST, find: "              if (!samePolicy(tenantId, base.compiled.policyRef)) return { allow: false };\n              const d = authorize(base.compiled", replace: "              const d = authorize(base.compiled" }] },
    {
      name: "取引の再確認で項目を確かめない",
      equivalent: "取引の再確認は、同じepoch（違えばstale）・同じpolicy（samePolicy）のときだけ認可に届く。RV-01から認可はversionの比較より先だが、行が変わればversionが進み（DBのtrigger）、手順4のconflictになる（facadeと旧入口はconfirm・disclosableNowで確かめ、決め直す）。したがって確定するのは、最初の決定と同じ行での、その項目でvalidateを通った変更だけで、答えは変わらない（防御の二重化。ADR-040）。ただし、versionが変わった行では、取引のshadowの記録（txShadowのaccesskit）が変わり得る",
      edits: [{ file: HOST, find: "              const allow = d.outcome === 'allow' && Object.keys(command.changes).every((f) => d.fields.includes(f));\n              if (resource.hostAuthorization !== undefined) {\n                const host = hostOutcome(resource, p, command.target.action, row);\n                txShadow", replace: "              const allow = d.outcome === 'allow';\n              if (resource.hostAuthorization !== undefined) {\n                const host = hostOutcome(resource, p, command.target.action, row);\n                txShadow" }],
    },
    { name: "受領の可視性を確かめない", edits: [{ file: HOST, find: "        visible: () => receiptVisible(principalId, tenantId),\n        confirm:", replace: "        visible: () => true,\n        confirm:" }] },
    { name: "入力DLPを渡さない", edits: [{ file: HOST, find: "        ...(resource.dlp?.input === undefined ? {} : { inputDlp: resource.dlp.input }),\n", replace: "" }] },
  ],
};
