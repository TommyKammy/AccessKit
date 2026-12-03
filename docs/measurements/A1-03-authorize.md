# A1-03 | mandatory制約と判定優先順位（authorize）

- 実施日: 2026-12-03 JST
- ブランチ: `a1/03-authorize`（main `661e2b2`の上）
- 受入: A01、A02、A03、A04、A10、A11
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/core/src/authorize.ts` | `authorize(compiled, request)`。contracts/11 §1.2の順位1〜10で判定する。例外を投げず、順位8より前にproviderを呼ばない |
| `packages/core/src/contract.ts` | `ErrorEvidence`を追加し、`AuthorizationDecision`に3つ目のメンバーを加えた（ADR-022、PO決定）。他の型は変えていない |
| `packages/core/src/limits.ts` | requestの上限`MAX_PRINCIPAL_ROLES`（256）と`MAX_RESOURCE_ATTRIBUTES`（64） |
| `packages/core/src/index.ts` | `authorize`と`ErrorEvidence`型をexport |
| `packages/core/test/support/reference-provider.mjs` | 試験専用の参照provider（ADR-017）。strict/1の条件照合を仕様から書いたもの。製品コードには含めない |
| `packages/core/test/support/reference-evaluator.mjs` | 試験専用の参照評価器。contracts/11 §1.1〜1.2の順位3〜10を本文から直接書いたもので、coreとコードを共有しない |
| ADR | ADR-022を追加。ADR-013に注記を加えた |

実装しないもの（scope外）は次のとおり。

- CASL provider（A1-04）。
- 実tarball consumerとCI（A1-06）。
- fieldsとevidenceは、契約の型を満たすのに必要なので実装した（一致grantの和集合、`ignoredRoleCount`）。A1-05はA05（複数ロールのfield和集合）のproperty試験と、evidenceの記録方針に絞れる（§6）。

## 2. authorizeの処理順と、契約の解釈

| 順位 | 検査 | 結果 | 証跡 |
|---:|---|---|---|
| 1 | requestの形・上限（下表） | error `INVALID_INPUT` / `LIMIT_EXCEEDED` | `ErrorEvidence` |
| 2 | `CompiledPolicy`が`compilePolicy`の返したobjectか | error `INVALID_POLICY` | `ErrorEvidence`（refなし） |
| 2 | providerの`version`がcompile時と同じか（読めない場合も不一致） | error `INVALID_POLICY` | 完全 |
| 3 | 登録済みのtype・action。attributesの全キーが登録済みで、catalogの型と一致すること | error `INVALID_INPUT` | 完全 |
| 4 | `expectedAccessEpoch` = `principal.accessEpoch` | deny `STALE_CONTEXT` | 完全 |
| 5 | policy・principal・resourceのtenantが一致 | deny `TENANT_MISMATCH` | 完全 |
| 6 | `active`かつ`membershipActive` | deny `INACTIVE` | 完全 |
| 7 | 候補のdeny・grantが参照する属性がすべてあること | error `INVALID_INPUT` | 完全 |
| 8 | 候補denyをproviderに照会し、1件でも一致すれば拒否 | deny `MANDATORY_DENY` | 完全（一致したdeny ID） |
| 9 | 候補grantをproviderに照会し、一致がなければ拒否 | deny `NO_GRANT` | 完全 |
| 10 | 一致grantのfields和集合 ∩ action.fields − hardProhibited | allow | 完全（一致したgrant ID） |

候補は、kind → 登録済みrole → action・typeの順で絞る（ADR-014）。denyの`roles: []`は、`principalKinds`に含まれる全主体に適用する。

### 順位1の形・上限（契約に値がない部分）

04 §5にはrequestの上限がないので、次のように決めた。いずれも拒否する側に倒している。

| 項目 | 条件 | 違反時 |
|---|---|---|
| request・principal・resource | plain object（prototypeが`Object.prototype`か`null`）で、契約のキーと完全に一致すること | `INVALID_INPUT` |
| `principal.id`・各`tenantId`・`resource.id`・`resource.version`・`accessEpoch`・`expectedAccessEpoch` | 可視ASCII（空白・制御文字なし）で1〜256文字。ADR-014の`svc:`のような名前空間を許す | `INVALID_INPUT` |
| `resource.type`・`action` | identifier（catalogと同じ規則）。未登録の値は順位3 | `INVALID_INPUT` |
| `kind`・`active`・`membershipActive` | `human`/`service`、boolean | `INVALID_INPUT` |
| `roles`の件数 | 256以下（未登録roleを含む） | `LIMIT_EXCEEDED` |
| `roles`の要素 | 1〜256文字の文字列。未登録のroleは無視し、`ignoredRoleCount`に異なる値の数を記録する | `INVALID_INPUT` |
| `attributes` | plain objectでキーは64以下（catalogは1 typeにつき64属性まで） | 件数超過は`LIMIT_EXCEEDED` |
| attributesの値 | string、boolean、safe integerのいずれか。symbolのキーは不可 | `INVALID_INPUT` |
| 文字列の値 | 2,048 UTF-8 bytes以下（04 §5のscalar上限） | `LIMIT_EXCEEDED` |

- reasonCodeがキーや要素の順序に左右されないよう、順位1は4回に分けて検査する。順番は、形（`INVALID_INPUT`）→件数（`LIMIT_EXCEEDED`）→要素（`INVALID_INPUT`）→文字列のbyte数（`LIMIT_EXCEEDED`）。
- getterの例外やProxyの例外は`INVALID_INPUT`とする。

### その他の解釈

- **入力のsnapshot:** requestは1回だけ読み、各メンバーを1回ずつ読んで、凍結したデータだけのコピーを作る。以後の検査とproviderはこのコピーだけを見る。呼出し側のobjectは変更も凍結もしない。attributesのコピーはprototypeなし（`null`）にする。
- **providerの戻り値:** 読むのは1回だけ。次のいずれかに当たれば`PROVIDER_ERROR`とする。
  - 候補外のID、重複、文字列以外のID、候補数を超える件数。
  - `status`の不正、例外。
  - `status: 'error'`のうち`code: 'unsupported'`だけは`UNSUPPORTED`、他のcodeは`PROVIDER_ERROR`。
- **denyとgrantの照会:** 別々に照会し、denyを先に照会する。denyが一致したらgrantは照会しない。候補が0件なら照会しない。
- **証跡の順序:** `matchedRuleIds`はproviderの返した順ではなく、policyの順にする。`fields`はcatalogの`action.fields`の順にする。どちらもrule・条件・fieldsの並び順に依存しない。
- **証跡の`tenantId`:** principalのtenant（requestの文脈）を記録する。policyのtenantは`policyRef`で分かる。

## 3. 検証

`pnpm install --frozen-lockfile --ignore-scripts && pnpm test`: **71 tests / pass 71 / fail 0**。typecheck（ADR-022の型差分の検査を含む）、`check:generated`、`check:boundaries`も成功した。

| ファイル | 件数 | 内容 |
|---|---:|---|
| `packages/core/test/authorize.test.mjs` | 17 | 下記 |
| `packages/core/test/exports.test.mjs` | 5 | 公開exportに`authorize`（引数2）を追加。`dist/authorize.js`はexports外 |
| `packages/core/test/contract.typetest.ts` | — | `ErrorEvidence`と`AuthorizationDecision`がADR-022の形と完全に一致すること。`authorize`の引数が契約と同一であること。契約の`AuthorizationDecision`が部分型であること |
| その他（A1-02から変更なし） | 49 | compile、validator、境界 |

`authorize.test.mjs`の内容:

- **fixture F01〜F32:** 32件すべてについて、outcome・reasonCode・fields（集合）・記載のevidenceが一致することを確認した。evidenceの各値がrequestと一致すること、凍結されていることも確認している。順位8より前の判定ではproviderが呼ばれない（A03）。
- **順位1:** 不正なrequest 50種がすべて`INVALID_INPUT`になり、証跡が`ErrorEvidence`になる。上限は境界値で確認した。
  - roles: 256件は通り、257件は超過。
  - attributesのキー: 64個は順位3に進み、65個は超過。
  - 文字列: 2,048 bytesは通り、2,049 bytesは超過。ASCII・日本語・絵文字の3通りで確認した。
  - 順位1の中での判定順（キー順を入れ替えても同じ結果）も確認した。
- **順位2:** 偽造した`CompiledPolicy` 8種（spread、`Object.create`、`structuredClone`、JSON経由、Proxy、null等）で確認した。いずれも`INVALID_POLICY`になり、refを含まない。providerの`version`がcompile後に変わった場合と、`version`の読み取りで例外が出る場合も確認した。
- **優先順位（A11）:** 11種の違反の全組合せ2,048通りで、§1.2の最上位の違反が結果になることを確認した。providerが呼ばれるのは順位8〜10だけであることも確認した。
- **provider（A01、A04）:** 不正な応答19種を、deny照会とgrant照会のそれぞれで試した（例外、null、候補外ID、他方の照会のID、重複、件数超過、getterの例外、`unsupported`等）。どれもallowにならない。
  - denyとgrantは別々に照会され、渡るのは候補だけで凍結されている。
  - 一致IDはproviderの返す順序に関係なく、policyの順になる。
- **候補（A10）:** denyの`roles: []`は、登録済みroleを持たない主体にも適用される。service主体には、service向けgrantだけが候補になる。
- **A02:** roleの全32組合せと、tenant不一致の3通りで、すべて`TENANT_MISMATCH`になる。
- **snapshot:** getterは1回だけ読まれる。評価中に呼出し側がobjectを変えても、providerと証跡には届かない。
- **決定性:** 同じrequest、キー順を逆にしたrequestで、同じ判定になる。
- **参照評価器との差分**（seed 20261203、既定2,000件）: 次のpolicy計9種で、outcome・reasonCode・fields・一致IDが参照評価器と一致することを確認した。
  - 例のpolicy。
  - rule・条件・grantのfieldsの順序をランダムに並べ替えたpolicy 8種（A04の順序非依存）。
  - allowに使われたgrantが、主体のkindを含むことも確認した（A10）。
  - 順位3〜10の各結果が、毎回一定数以上出ることもassertしている。
- **例外を投げない:** requestの各メンバーをランダムな値（関数、symbol、BigInt、Date、Map等）に置き換えても、常に凍結された判定が返る。

追加の確認:

- `AK_RUNS=20000`、`AK_SEED=7`のいずれでも全件成功した。
- **試験が欠陥を検出すること:** build済みの`dist/authorize.js`に17通りの欠陥を1つずつ入れて試験した。到達できる15通りはすべて失敗した（失敗件数1〜8）。
  - 検出された欠陥の例: epochとtenantの順序の入替え、順位7の削除、`principalKinds`の無視、重複IDの受理、provider版の検査なし、未登録属性キーの無視、`membershipActive`の無視、grantをdenyより先に照会、`ignoredRoleCount`の誤り、上限の判定順、呼出し側objectをproviderへ渡す、policy tenantの照合なし、`unsupported`の取り違え、偽造objectからのref複製、fieldsの順序。
  - 検出されなかった2通りは、compileが保証する前提のため到達できない。1つはgrantの`roles: []`を全role扱いにする欠陥（schemaがgrantの空rolesを拒否する）。もう1つは、未登録roleを候補判定に使う欠陥（ruleは登録済みroleしか参照できない）。
- `ErrorEvidence`の`providerVersion`を必須にする変更と、reasonCodeを増やす変更を入れると、typecheckが失敗することを確認した。

## 4. 性能・サイズ（初期値）

計測は他のプロセスが動いている状態で行い、負荷と温度は制御していない。providerは試験用の参照provider（`reference-provider.mjs`）で、CASLではない。

| 項目 | 値 |
|---|---|
| hot authorize（典型: 32 rules・各4条件、全ruleが候補、28 grantが一致、入力検証込み） | p50 0.014 ms / p95 0.019 ms / p99 0.025 ms（20,000回。目標p95 ≤ 1 ms、08 §2） |
| 例のpolicy、F01（allow） | p50 0.0037 ms / p95 0.0043 ms |
| 例のpolicy、F05（mandatory deny） | p50 0.0032 ms / p95 0.0046 ms |
| 例のpolicy、F08（stale。providerを呼ばない） | p50 0.0020 ms / p95 0.0025 ms |
| core bundle（esbuild 0.28.2、minify、ESM、`compilePolicy`と`authorize`） | 63,768 bytes / 9,999 bytes gzip（`gzip -9`。目標 ≤ 20 KiB、08 §2） |
| core bundle（`authorize`だけ） | 6,151 bytes / 2,378 bytes gzip |
| `dist`のJS合計（未bundle） | 249,113 bytes / 22,754 bytes gzip |

esbuildはA1-02と同じく、rootの依存に加えず、`poc/g0`に入っているものを使い捨てのscriptから使った。

## 5. 依存差分

なし（`package.json`と`pnpm-lock.yaml`は変更していない）。`@accesskit/core`の依存は0のまま。

## 6. 安全上の残余リスク・未検証

- **条件照合はproviderに依存する:** AccessKitは候補の抽出と戻り値の形を検査する。ただし、一致したdenyを「一致なし」と返すproviderは検出できない。その場合、強制denyが効かずにallowになり得る（03 §3でCASLに委ねた責務）。A1-04でCASL providerを実装し、A1-06で参照matcherとの差分試験を行って確かめる。
- **公開型の差分（ADR-022）:** ホストは証跡を読む前に、`ErrorEvidence`かどうかを判別する必要がある。
- **requestの上限値は今回決めた初期値:** roles 256、attributesキー64、IDは可視ASCII 256文字以下。非ASCIIのprincipal IDは拒否する（03 §1の不変IDを前提）。IdPのroleが256を超えるホストでは、ホスト側でcatalogのroleに絞って渡す必要がある。値の変更はPOの判断事項として残す。
- **providerに渡すrequestは凍結している:** 渡したobjectを変更するprovider（例: CASLの`subject()`でobjectに型情報を書き込む実装）は失敗する。A1-04のproviderはコピーを使う必要がある。
- **到達できない防御:** `hardProhibitedFields`の除外とgrantの`roles: []`の扱いは、compileの検査がある限り効果を持たない。試験では検出できない（§3）。
- **Proxyの検出はしない:** requestは1回だけ読んでコピーするので、読み取り後の変化は届かない。ただし、読み取り中のProxyの振る舞いそのものは保証しない（04 §2と同じ前提）。
- **A1-05とのscopeの重なり:** fields和集合とevidenceは今回実装した。A1-05のscopeを、A05のproperty試験とevidenceの記録方針（`matchedRuleIds`を外部に出さない等）へ絞ることを提案する。
- **未実施:** CASL provider（A1-04）、fast-checkによるproperty試験（今回は自前の決定的PRNGで代用）、実tarball consumer、CI（いずれもA1-06）。
