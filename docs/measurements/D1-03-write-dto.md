# D1-03 | write DTO検証

- 実施日: 2026-12-04 JST
- ブランチ: `d1/03-write-dto`（main `2b409d7`の上）
- 受入: D04（write DTO: read許可と分離、未知・禁止fieldは全体拒否）
- 範囲（backlog）: 別action・field禁止
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3、Ajv 8.20.0（試験のみ）、esbuild 0.28.2

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/protector-json/src/write.ts`（新規） | `validateWrite(compiled, decision, target, input)`: クライアントの書込み入力（部分更新）を、writeのdecisionと照合し、変更の新しいobject（`changes`）を返す。`WRITE_ERROR_CODES` |
| `src/binding.ts`（新規） | decisionの束縛（allow、policy・catalog・provider・tenant、actionの方向、fields ⊆ actionFields）を、`projectRead`から切り出した`bindDecision`。readとwriteで共通に使う |
| `src/project.ts` | `bindDecision(…, 'read')`を使うようにした（振舞いは変えない）。型の照合`scalarOf`を、writeでも使えるようにexportした（package内部） |
| `src/schema.ts` | `writeSchemaOf(compiled, type, action)`（write actionの入力schema）と、`WriteSchema`型を加えた |
| `test/support/write-catalog.mjs`（新規） | write actionが2つ（update・escalate）、全型のfield、updateに必須禁止のfield、grantごとに違うwrite field |
| `scripts/package-check.mjs`、`test/consumer/` | bundleのentryと、consumerの実行・型の確認に、writeの検証を加えた |
| 試験 | `write.test.mjs`（11件）、`test/property/write.property.test.mjs`（2件）。exportの一覧を更新した |
| ADR | ADR-027（proposed）を追加した。ADR-005・ADR-025に注記を加えた。一覧とREADMEを更新した |

参照ホストは変えていない。writeのrouteは、transaction内の再検証と監査outboxを含めて、I1・E1で加える（§7）。

## 2. 仕様（ADR-027）

`validateWrite`は例外を投げず、次の順で最初に当たったものを返す。同じ区分の中では、入力のキーの順序に結果が依存しない。

| reasonCode | 条件 |
|---|---|
| `NOT_ALLOWED` | decisionがallowでない |
| `BINDING_MISMATCH` | 別のpolicy・catalog・provider・tenant、未登録・readのaction、action外か重複したfields。targetのtype・id・tenantId・version・actionがdecisionと一致しない |
| `INVALID_TARGET` | targetが、`{type, id, tenantId, version, action}`のstringだけを持つplain recordでない（ホストの誤り） |
| `INVALID_INPUT` | 入力が、自身のdata propertyだけのplain recordでない。空。typeのfield数よりキーが多い。revokeしたProxy |
| `UNKNOWN_FIELD` | typeのfieldでないキー（属性名、`__proto__`、`constructor`、`toJSON`、大文字小文字違い） |
| `FIELD_NOT_ALLOWED` | decisionが許可しないキー（必須禁止、readだけのfield、別のactionのfield、grantにないfield、`id`） |
| `INVALID_VALUE` | catalogの型でない値（nullも、`"1"`も、`1.5`も、lone surrogateを含むstringも拒否） |

- `changes`は、入力のfieldだけを、actionのfield順に持つ新しいnull-prototypeのobjectで、freezeする。`-0`は`0`にする。
- 部分更新で、空の入力は拒否する。nullでfieldを消す書込みは扱わない。
- `writeSchemaOf`は、閉じたobject（actionのfield − 必須禁止、すべてoptional、`minProperties: 1`）を返す。decisionはこれより少ないfieldしか許可しないことがある。

## 3. 検証

`pnpm test`: **195 tests / pass 195 / fail 0**（D1-02の182件に13件を加えた）。

| 受入 | 主な試験 |
|---|---|
| D04（read許可と分離） | agentはtitle・statusをreadできるが、readのdecisionではwriteできない（targetのactionがreadでもupdateでも`BINDING_MISMATCH`）。escalateの許可（escalated・priority）は、同じfieldをupdateも受け付けるが、updateには使えない。その逆も同じ。property: writeのdecisionを`projectRead`に渡すと、常に`BINDING_MISMATCH` |
| D04（未知field） | 正しい変更と並んでいても、未知のキーが1つあれば全体を拒否する。JSON.parseで作った自身の`__proto__`キーも拒否する |
| D04（禁止field） | 必須禁止の`secretKey`（updateのactionには含まれる）、readだけの`internalNote`、`id`、grantにないfield（employeeはtitleだけ）を、それぞれ全体拒否する |
| 順序に依存しない | キーの順序を逆にしても、同じ区分の理由になる（未知 → 未許可 → 値） |
| 値の型 | null、`"1"`、`1.5`、2^53、NaN、Infinity、BigInt、配列、object、lone surrogate、`"true"`を拒否する。safe integerの最小値と空文字列は受け付ける |
| 入力の形 | 空、null、文字列、配列、Map、classのinstance、継承したproperty、getter（呼ばれないことも確認）、列挙不可のproperty、symbolのキー、revokeしたProxy、typeのfield数を超えるキーを拒否する |
| target・decision | resourceのid・version・tenant・typeの不一致、targetの形の誤り、deny（必須拒否、所有者でない）、手でfieldsを広げたdecision、fieldsの重複、別のcompiled policyのdecisionを拒否する |
| D04（モデル） | property: policy（各write grantのfieldをランダムな部分集合にする）、principal、resource、target、入力（typeのfield、属性名、未知名、全JSON型の値、ill-formedな文字列）をランダムに作り、D04の独立のモデルと結果を比べた。成功のときは`changes`が入力と同じで、actionのfield順であることも確かめた |
| schema | property: `writeSchemaOf`をAjv（strict）でcompileし、`validateWrite`が受け付ける入力はschemaにも適合し、schemaが拒否する入力は`validateWrite`も拒否することを確かめた。単体: 必須禁止のfieldを含まない、readのactionではundefined |
| 例外なし | property: decision・target・入力に`fc.anything`（null-prototype、BigInt、Map、Set、boxed value、疎な配列を含む）を渡しても、例外を投げず、freezeした結果と既知の理由を返す |

property試験（既定2,000件）の生成の分布は、成功と6つの理由のそれぞれが、件数の1%以上であることを試験の中で確かめた（`INVALID_TARGET`は単体試験と、任意のtargetの性質試験で扱う）。`AK_RUNS=20000`と`AK_SEED=7`（2,000件・20,000件）でも全件成功した。

## 4. 実tarball consumer（Q03）

`pnpm run package:check`: **ok**。

- **tarball:** protector-jsonは20ファイル、10,663 bytes。依存は変わらない（dependencyは0、peerはcore）。
- **consumer:** F01〜F32のupdateのallow（1件）を、installしたprotector-jsonで検証した。許可されたfieldはすべて受け付け、`internalNote`を加えると`FIELD_NOT_ALLOWED`になった。
- **型:** `validateWrite`の結果のunion、`WriteSchema.minProperties`、`WriteTarget`にactionが必須であることを、公開した`.d.ts`で確かめた。
- **bundle（esbuild、neutral、minify、gzip -9）:**

| bundle | 内容 | bytes | gzip | 予算 |
|---|---|---:|---:|---|
| protector-json | 投影、保護、writeの検証、schema | 11,145 | 3,763 | — |
| json-protection-profile | core + provider-casl + protector-json | 94,565 | 20,070 | 100 KiB（暫定） |

## 5. 試験が欠陥を検出すること

binding・write・schema・projectに、27通りの欠陥を1つずつ入れた。D1-01〜D1-03の試験（property試験は300件）と参照ホストの試験を実行すると、**27通りすべてで失敗した**。

| 区分 | 欠陥 |
|---|---|
| binding（6通り） | actionの方向を見ない、fieldsの重複を許す、action外のfieldsを許す、policyRefを比べない、tenantを比べない、`projectRead`がwriteで束縛する |
| target（6通り） | action・version・id・tenant・typeを比べない、値の型を見ない |
| 入力のキー（6通り） | 空を許す、キー数の上限を外す、未知のキーを許す、未許可のキーを許す、区分の判定を入力の順序で行う、未許可を未知より先に判定する |
| 値と結果（7通り） | 型を見ない、integerをstringとして照合する、入力の順序で`changes`を作る、`changes`をfreezeしない、`changes`が`Object.prototype`を持つ、結果をfreezeしない、例外をtargetの誤りとして返す |
| schema（2通り） | readのactionにもschemaを返す、typeの全fieldをpropertyにする |

## 6. 性能

使い捨てのscriptで計測した。

- **入力:** agentのupdateのdecisionに、4 field（多バイト文字と絵文字を含むtitle、status、priority、escalated）の入力。JSONで13,060 bytes。
- **方法:** 2,000回のwarmupの後、20,000回の`validateWrite`を測った。2回実行した。

| 実行 | p50 | p95 | p99 | max |
|---|---:|---:|---:|---:|
| 1 | 0.0154 ms | 0.0173 ms | 0.0217 ms | 0.1116 ms |
| 2 | 0.0155 ms | 0.0170 ms | 0.0217 ms | 0.1225 ms |

stringのlone surrogateの検査が、入力の長さに比例する。開発機の値なので、本番環境へ一般化しない。

## 7. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | writeの経路では、`validateWrite`の`changes`だけをホストの更新処理に渡す。parse済みの入力objectを、そのまま更新に使わない | E1-01（Enforcement composition） |
| 2 | 変更後の業務制約、追加の認可、transaction内での現在のepoch・resource version・権限の再検証、業務更新・operation result・監査outboxの同時確定（03 §4） | E1・I1。参照ホストのwriteのrouteは、ここで加える |
| 3 | 入力のbyte上限は、境界のJSON parseで適用する（`validateWrite`はparse済みのobjectを受け取る） | E1（PEPの入口） |
| 4 | catalogのwrite actionに、tenant・id・owner・role・classification・versionを入れないこと。catalogには「識別子」の印がなく、coreは強制できない | catalogの検査を強めるか（例: 識別子の印）を、POが決める。S08の残りは管理専用commandと変更後の検証（06） |
| 5 | クライアントへの応答（どの理由を、どのstatusで見せるか）は決めていない | E1-01。readのADR-023（allow以外は同じ404）と揃えるかを決める |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 8. 依存差分

外部依存の追加はない。lockfileの差分もない。protector-jsonのruntimeの依存は0のままである。

## 9. 安全上の残余リスク・未検証

- **変更前のsnapshotでの照合だけ:** decisionの後にresourceが変わった場合（ownerの変更など）は、`validateWrite`では分からない。ホストがtransaction内で再検証する（§7 #2）。
- **同一プロセスのcodeは信頼する前提:** Proxyの検出は保証しない（04 §2）。一貫した値を返すProxyは、plainなrecordとして読まれる。
- **理由のコードの開示:** `UNKNOWN_FIELD`と`FIELD_NOT_ALLOWED`を区別して返す。ホストがこれをそのままクライアントに返すと、「そのfieldはtypeにあるが、許可されていない」ことが分かる。返し方はホストが決める（§7 #5）。
- **ADR-027はproposed:** 採否はPOが決める。
