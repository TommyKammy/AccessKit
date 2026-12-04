# D1-01 | 平坦DTO allow-list

- 実施日: 2026-12-04 JST
- ブランチ: `d1/01-flat-dto-allowlist`（main `fde7b07`の上）
- 受入: D01（許可field投影: 未許可keyも値も非公開）、D02（未知field・配列・型・Unicode: 登録外は拒否、Schema適合）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3、Ajv 8.20.0（試験のみ）、esbuild 0.28.2

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/protector-json/`（新規、`@accesskit/protector-json`、private） | `projectRead`（許可fieldだけの新しいobject）、`outputSchemaOf`（出力のJSON Schema）、`PROJECTION_ERROR_CODES`。runtimeの依存は0で、`@accesskit/core`はpeerDependency |
| `packages/core/src/describe.ts`（新規）、`contract.ts`、`index.ts` | `describeAction`と`ActionDescription`（ADR-025、契約の型の差分）。compiled catalogの、1つのtype・actionの読取り専用の写し |
| `examples/reference-host/` | 応答の本文を`projectRead`で作るようにした（`dtoOf`を廃止し、`fieldSourceOf`を追加）。投影の失敗も同じ404にし、理由はログの`projection`に出す |
| `scripts/check-boundaries.mjs` | protector-jsonの依存境界（coreだけ）を追加した |
| `scripts/package-check.mjs`、`test/consumer/` | protector-jsonのtarball検査と、consumerでの実行・型検査を追加した。bundleは`protector-json`と`json-protection-profile`（予算100 KiB）の2つを追加した。runtimeでimportしてよいpeer（`runtimePeers`）を明示した |
| 試験 | `packages/protector-json/test/project.test.mjs`（14件）、`packages/core/test/describe-action.test.mjs`（4件）、`test/property/projection.property.test.mjs`（4件）、参照ホスト1件、`test/support/typed-catalog.mjs`（全型のfield・hardProhibited・write actionを持つ試験用catalog） |
| ADR | ADR-025（proposed）を追加した。ADR-005に注記を加えた。一覧とREADMEを更新した |

## 2. 投影の仕様（ADR-025）

`projectRead(compiled, decision, source)`は、`authorize`のallowと、判定に使った行から読んだ値（`FieldSource`）を受け取る。`FieldSource`は、`type`・`id`・`tenantId`・`version`・`values`（catalogのfield名→値）からなる。次の順で検査し、最初に当たったものを返す。例外は投げない。

| 順 | 検査 | 結果 |
|---:|---|---|
| 1 | decisionがallow | `NOT_ALLOWED` |
| 2 | decisionのpolicyRef・catalogRef・providerVersion・tenantがcompiled policyと一致する。actionが登録済みのreadである。`fields`が`actionFields`の部分集合で、重複しない | `BINDING_MISMATCH` |
| 3 | sourceとvaluesが、plainなrecordである（下記）。valuesのキーが、typeのcatalog fieldsの中にある | `INVALID_SOURCE` |
| 4 | sourceのtype・id・tenantId・versionが、evidenceと一致する | `BINDING_MISMATCH` |
| 5 | 許可fieldのうち存在する値が、catalogの型（lone surrogateのないstring、safe integer、boolean）である | `INVALID_SOURCE` |

- **plainなrecord:** prototypeが`Object.prototype`か`null`で、自身のenumerableなdata propertyだけを持ち、キーが文字列だけのobject。accessorは呼ばずに拒否する。
- **出力:** 新しいnull-prototypeのobjectで、freezeする。
  - catalogのactionの順に、許可されてsourceにあるfieldだけを入れる。
  - sourceにない許可fieldは出さない（defaultやplaceholderを入れない）。
  - 許可されていないfieldは、値を読まず、型も検査しない。キーがcatalogのfieldかどうかだけを見る。
  - 変換は、`-0`を`0`にすることだけである。
- **`outputSchemaOf`:** readのactionについて、`additionalProperties: false`、全field optional、catalogの型（integerはsafe integerの範囲）のJSON Schema 2020-12を返す。write actionは`undefined`を返す（D1-03で扱う）。

## 3. 検証

`pnpm test`: **159 tests / pass 159 / fail 0**（I0-01の136件に23件を加えた）。

| 受入 | 主な試験 |
|---|---|
| D01 | 単体: 許可fieldだけがactionの順で出る。未許可fieldはキーも値も出ない（`null`のplaceholderもない）。hardProhibitedはcatalogのactionにあっても出ない。decisionのfieldsの順を入れ替えても、出力の順は変わらない。sourceにない許可fieldは出ない。出力は新しい凍結objectで、sourceを変えない |
| D01 | property: ランダムなpolicy・requestのallowで、出力のキーが「許可され、かつsourceにあるfield」とactionの順で一致し、値が等しい。未許可fieldは出ない。出力がAjv 2020の`outputSchemaOf`に適合する |
| D02 | 単体: catalog外のキー（属性名、`__proto__`・`constructor`・`toString`、大文字違い）はwhole reject。getter（呼ばれないことも確認）、非enumerable、class instance、prototypeを継承したobject、配列、Map、symbolのキー、revokeしたProxyも拒否する。許可fieldの値の型違反（`null`、`undefined`、小数、NaN、±Infinity、2^53、BigInt、配列、object、lone surrogate）も拒否する |
| D02 | property: catalog外のキーを1つ加えると、何が許可されていても`INVALID_SOURCE`になる。許可fieldの値を型違反にすると`INVALID_SOURCE`、未許可fieldの値を型違反にしても出力は同じ。allow以外は`NOT_ALLOWED`。resourceのid・version・tenant・typeを1つ変えると`BINDING_MISMATCH` |
| D02 | Schema: 出力は常に`outputSchemaOf`に適合する。schemaは、hardProhibitedのfield、catalog外のキー、小数・範囲外の整数、型違いを拒否する |
| 束縛 | 単体: 別digestでcompileしたpolicy、複製した`CompiledPolicy`、write actionのallow、改変したdecisionのfields・evidence（ref、provider版、tenant、action、type）は`BINDING_MISMATCH` |
| 参照ホスト | 応答が`projectRead`経由になり、I0-01の同値性試験（7主体×6行）がそのまま通る。新しい試験: storeが壊れた行（titleが数値、internal_noteにlone surrogate）を返すと、agentには同じ404になり、ログに`projection: INVALID_SOURCE`が出る。internal_noteを許可されないemployeeには200になる（未許可fieldの値は読まない） |
| core | `describeAction`: 全fieldの型（catalog順）と、`action.fields − hardProhibited`。write actionの方向。未登録のtype・action、非文字列、複製した`CompiledPolicy`には`undefined`。結果は深く凍結し、呼ぶたびに新しいobjectを返す |

## 4. 実tarball consumer（Q03）

`pnpm run package:check`: **ok**。

- **tarball:** `@accesskit/protector-json`は8ファイル、3,832 bytes。
  - dependencyは0、peerDependencyは`@accesskit/core` 0.0.0、`private: true`。
  - runtimeの`.js`がimportするのは、相対pathと`@accesskit/core`だけ。
- **runtimeのpeer:** protector-jsonは、runtimeで`describeAction`を呼ぶ。
  - coreの`CompiledPolicy`登録表はmoduleの状態なので、coreはアプリに1つのinstanceでなければならない。dependencyで別のcoreを持つと、全decisionが`BINDING_MISMATCH`になる。
  - そこでpeerとし、`package-check.mjs`の`runtimePeers`で、runtimeのimportを許すpeerを明示した。provider-caslは従来どおり、coreを型でだけ参照する。
- **consumerの実行（`app.mjs`）:** F01〜F32のうち、readのallow 7件を、installしたprotector-jsonで投影した。全件okで、キーがdecisionのfieldsと一致した。
  - consumerのcoreでcompileしたpolicyを、protector-jsonが認識できたことになる（同じinstance）。
  - exportの一覧と、deep importの拒否も確かめた。
- **型検査（`app.ts`）:** 次を確かめた。
  - `ProjectionResult`の絞り込み（失敗時に`dto`がない）。
  - `FlatDto`がread-onlyであること。
  - `describeAction`・`outputSchemaOf`の型。
  - deep importの型エラー。

| entry | 内容 | bytes | gzip | 予算（08 §2） | 出力に残ったpackage |
|---|---|---:|---:|---:|---|
| protector-json | `projectRead`、`outputSchemaOf` | 3,511 | 1,378 | — | protector-json、coreの`describe.js`と登録表だけ（compile・authorize・validatorは入らない） |
| json-protection-profile | core + provider-casl + protector-json | 87,303 | 17,882 | 100 KiB（暫定。redact・enforcementを含めた累積の予算） | 上の和集合 |
| core-authz | （参考）`compilePolicy`、`authorize` | 63,791 | 10,004 | 20 KiB | coreの変更（`describeAction`）は入らず、A1-06と同じ値 |
| authz-profile | （参考）core + provider-casl | 83,850 | 16,901 | 60 KiB | A1-06と同じ値 |

## 5. 試験が欠陥を検出すること

protector-jsonとcoreの`describeAction`のソースに、32通りの欠陥を1つずつ入れた。buildし直し、D1-01の試験・参照ホストの試験（property試験は300件）を実行すると、32通りすべてで失敗した。

| 区分 | 欠陥 |
|---|---|
| decisionの束縛（8通り） | evidenceのoutcome、policyRef、catalogRef、provider版、evidenceのtenantとcompiled policyのtenant、をそれぞれ照合しない。write actionを投影する。action外のfieldを受け付ける。fieldの重複を受け付ける |
| sourceの形（7通り） | catalog外のキーを受け付ける。getterを呼んで読む。非enumerableを受け付ける。どのprototypeも受け付ける。symbolのキーを読み飛ばす。キー数の上限なし。sourceに6つ目のキーを許す |
| resourceの束縛（3通り） | id、version、tenantを照合しない |
| 出力（10通り） | 存在するfieldをすべて出す。ないfieldを`null`で出す。lone surrogateを通す。safe integerの範囲外を通す。`-0`をそのまま出す。凍結しない。`Object.prototype`を持つ。例外を外へ投げる。decisionの順で出す。`describeAction`がhardProhibitedを除かない |
| schema（4通り） | 開いたschemaにする。全fieldをrequiredにする。integerの範囲を広げる。write actionにもschemaを返す |

最初の実行では、7通りが検出されなかった。それぞれ次のとおり扱い、すべて検出されることを確かめた。

- **冗長な検査（2通り）:** decisionのfieldsの件数の上限と、sourceのキー数の一致の検査。他の検査（action内・重複なし、キー数の上限5）から導かれるので、codeから外した。
- **試験の不足（3通り）:** 次の3つの試験を加えた。
  - evidenceとsourceのtenantはそろっているが、compiled policyとは違う場合。
  - キーの少ないobjectに、symbolのキーがある場合。
  - decisionのfieldsの順を入れ替えた場合。
- **変異の書き直し（2通り）:** sourceのキー上限の変異は、上限を6にする形に直した。schemaのintegerの変異は、型が合う形に直した（最初は型エラーでbuildできなかった）。

## 6. 性能（08 §2「JSON projection: 10 KiBの登録済みDTO、p95 2ms以下」）

使い捨てのscriptで計測した。

- **入力:** 試験用catalogのagent（6 field許可、うち文字列2つで多バイト文字を含む）。出力は10,287 bytes。
- **方法:** 2,000回のwarmupの後、20,000回の`projectRead`を`performance.now()`で1回ずつ測った。2回実行した。

| 実行 | p50 | p95 | p99 | max |
|---|---:|---:|---:|---:|
| 1 | 0.0134 ms | 0.0150 ms | 0.0187 ms | 0.1268 ms |
| 2 | 0.0146 ms | 0.0157 ms | 0.0203 ms | 0.0778 ms |

予算（p95 2 ms）に対して、2桁以上の余裕がある。この値は投影だけのもので、serialize（bytesの確定）、mask、DLPは含まない。それらはD1-02とE1で、累積で測る。開発機の値なので、本番環境へ一般化しない。

property試験は、既定の2,000件で約9秒、`AK_RUNS=20000`で約85秒かかった（4件）。CIの夜間実行の時間が、その分増える。`AK_SEED=7`でも全件成功した。

## 7. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | `describeAction`はcoreの公開APIの追加で、契約の型の差分である | ADR-025（proposed）。採用なら、contracts/11 §1への追記案として扱う |
| 2 | 出力はまだJS objectで、bytesに確定していない。04 §2.5（最終schema検証、byte上限、UTF-8 serialization、防御コピー）は未実装 | D1-02（D03: 参照共有・serializer・検査後変更）。`FlatDto`はprimitiveだけを持つ凍結objectで、元のobjectへの参照はない。これを、serializeとsealの入力にする |
| 3 | 固定文字列のマスク（ADR-005、D8）は、出力schemaの型を変える（数値のmaskは明示のunionか削除。04 §2.3） | D1-02: `outputSchemaOf`を、maskの表現を含む形に拡げる |
| 4 | write DTOは、`describeAction(..., 'update')`の`direction: 'write'`と`actionFields`で検査できる。`projectRead`はwrite actionのdecisionを`BINDING_MISMATCH`にする | D1-03（D04） |
| 5 | 参照ホストの`fieldSourceOf`（NULLの列は欠落、safeな範囲のBigIntはNumber）は、I0-01の発見#3の規則と同じである | I1-01のsnapshot生成規則に、field sourceの規則も含める |
| 6 | 投影の失敗（`INVALID_SOURCE`、`BINDING_MISMATCH`）は、ホストで404になり、利用者には見えない | E1-03の運用指標の対象に、projectionの結果を加える（ADR-018の`protection_blocked`か、別の名前か） |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 8. 依存差分

外部依存の追加はない。

- protector-jsonは、runtimeの依存が0で、`@accesskit/core`はpeerである。
- ルートの`devDependencies`に、`@accesskit/protector-json`（`workspace:*`）を加えた。参照ホストの`dependencies`にも加えた。
- Ajv 8.20.0は既存のdevDependencyで、試験だけで使う（`ajv/dist/2020.js`）。
- lockfileの差分は、workspaceのlinkだけである。

## 9. 安全上の残余リスク・未検証

- **Proxyは検出しない:** valuesがProxyだと、`ownKeys`・`getOwnPropertyDescriptor`のtrapがホストのcodeとして動く。投影は、trapが返した値を1回だけ読んでprimitiveとして写す。trapが例外を投げれば`INVALID_SOURCE`になる。ただし、Proxyであること自体は検出しない（04 §2「Proxy検出を保証しない」）。
- **同じ行であることは、ホストの責務:** 束縛で照合するのは、type・id・tenant・version。versionが同じまま中身が変わる保存方式では、別の読込みの値を区別できない。参照ホストは、判定と投影に同じ`row` objectを使う。
- **decisionの偽造:** decisionはplainなobjectで、信頼されたホストのcodeが渡す前提である。refと`actionFields`との照合で誤用は防ぐが、ホストのcodeによる捏造を防ぐ暗号的な保証ではない（contracts/11 §3の`ProtectedResponse`と同じ位置付け）。
- **未許可fieldの値は検査しない:** ホストの不整合（壊れた値）は、そのfieldを許可された主体のときにだけ表に出る（ADR-025の代替案を参照）。
- **bytes・上限は未実装:** 文字列の長さの上限、出力1 MiBの上限は、D1-02とE1で扱う。
- **ADR-025はproposed:** 採否はPOが決める。不採用の場合は、投影APIの形を改める。
