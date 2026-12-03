# A1-05 | field結果と証跡

- 実施日: 2026-12-03 JST
- ブランチ: `a1/05-fields-evidence`（main `915ea40`の上）
- 受入: A05、A01
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3

## 1. 変更範囲

fields（一致grantの和集合）、reason code、`ignoredRoleCount`、`matchedRuleIds`は、A1-03で`authorize`に実装済みである。判定結果の型を満たすのに必要だったため（A1-03記録 §6で、A1-05のscopeを試験と記録方針に絞ることを提案した）。

A1-05では次の2つを行った。製品コードの変更はない。

- 性質試験を追加した。
- 証跡の記録方針を、試験で固定した。

| 対象 | 内容 |
|---|---|
| `packages/core/test/fields-evidence.test.mjs`（新規） | A05・A01・INV-08・INV-14の試験10件 |

## 2. fieldsと証跡の決まり（試験で固定したもの）

| 項目 | 決まり | 出典 |
|---|---|---|
| fields | 一致したgrantのfieldsの和集合 ∩ `action.fields` − `hardProhibitedFields`。catalogの`action.fields`の順で、重複しない | contracts/11 §1.2 順位10、03 §2 |
| 一致しなかったgrant | 候補でも、条件が一致しなかったgrantのfieldsは含めない。主体が持たないroleのgrantは、条件がなくても含めない | A05 |
| readとwrite | 別のaction。update grantのfieldsはreadの判定に出ず、その逆もない | INV-08 |
| fieldsが空のgrant | 一致すれば、fieldsが空のallowになる（何も開示・変更できない） | 03 §2 |
| hardProhibited | compileがgrantへの指定を拒否する。判定でも除外する（防御。compileがある限り到達しない） | 03 §2、contracts/11 §1.3 |
| allow以外の判定 | `fields`キーを持たない | 契約の型 |
| `matchedRuleIds` | `MANDATORY_DENY`なら一致したdenyだけ、allowなら一致したgrantだけを入れる。それ以外は空。policyの順で、重複しない。件数はrule総数（256）以下 | contracts/11 §1（内部限定、最大数制限） |
| `ignoredRoleCount` | 主体の未登録roleの、異なる値の数。名前は記録しない | contracts/11 §1.1 |
| 証跡に入れないもの | 属性値、未登録role名。順位1・2のerrorでは、request由来の値を何も入れない（ADR-022） | INV-14 |

## 3. 検証

`pnpm test`: **106 tests / pass 106 / fail 0**（A1-04の96件に10件を追加）。`AK_RUNS=20000`と`AK_SEED=7`でも、追加した試験は全件成功した。

| 試験 | 内容 |
|---|---|
| A05: 一致grantだけの和集合 | fieldsが互いに重ならない5つのgrantで確認した。一致の組合せごとに、fieldsと一致IDが期待どおりになる。持たないroleのgrantは含まれない。一致なしは空のallowではなく`NO_GRANT`になる |
| A05/INV-08: readとwrite | update grantのfieldsはreadに出ない。read専用roleのupdateは`NO_GRANT` |
| fieldsが空のgrant | allowで、fieldsは空の凍結配列 |
| hardProhibited | grantに指定するとcompileが`INVALID_POLICY / semantic`。禁止fieldを含むcatalogでも、判定に出ない |
| A05: 和集合（ランダム） | ランダムなpolicyとrequestで確認した（seed 20261203、2,000件）。allowのfieldsが、一致grantのfieldsの和集合（catalog順）と完全に一致する。一致grantはすべて、requestのaction・kindと、主体の持つroleに当てはまる。allow以外は`fields`を持たない |
| A05: roleの追加 | 登録済みroleを1つ加えても、allowのfieldsは減らない。allowでなくなる場合は、`MANDATORY_DENY`に限る |
| A01/INV-03: denyの追加 | denyを1つ加えたpolicyでは、新たなallowもfieldの増加も起きない |
| A01: grantなし・provider未設定 | 適用できるgrantがなければallowにならない。providerが`undefined`・`null`・`{}`・`version`だけのobjectなら、compileは`INVALID_POLICY / provider`になる。その結果を`authorize`に渡しても`INVALID_POLICY` |
| 証跡（ランダム） | `matchedRuleIds`の中身が判定理由と対応し、256件以下。`ignoredRoleCount`は重複を数えず、大文字小文字や空白の違う値は別のroleとして数える |
| INV-14: 漏えい（ランダム、2,000件） | 属性値・未登録role名・未登録属性キーの値・不正なkind・型違反の値に、一意のmarkerを入れた。偽造した`CompiledPolicy`も混ぜて、判定全体のJSONにmarkerが現れないことを確認した |

**試験が欠陥を検出すること:** build済みの`dist/authorize.js`に7通りの欠陥を1つずつ入れ、追加した試験だけで毎回失敗することを確認した。

- 候補grantすべてのfieldsを使う。
- 先頭の一致grantだけを使う。
- fieldsをgrantの順にする。
- `ignoredRoleCount`で重複を数える。
- 証跡にattributesを入れる。
- `NO_GRANT`に候補IDを入れる。
- 最小のerror evidenceにrequestの値を入れる。

最後の欠陥は、最初の試験では検出できなかった。偽造した`CompiledPolicy`のときだけ通る分岐だったためで、漏えいの試験に偽造objectを混ぜて検出できるようにした。

CASL providerは、A1-04の差分試験で参照providerと同じ判定（fields・一致IDを含む）になることを確認済みである。そのため、ここで参照providerについて示した性質は、CASL providerでも成り立つ。

## 4. 依存差分

なし。

## 5. 安全上の残余リスク・未検証

- **`matchedRuleIds`は内部限定:** 外部APIやエラー応答に出さないのは、ホストの責務である（contracts/11 §4）。AccessKitは件数をrule総数以下に抑えるだけで、出力先は制御しない。
- **fieldsが空のallow:** 何も開示しないallowでも、「対象が存在する」ことは伝わる。空bodyの認可を存在の開示に使わないのは、ホストの責務である（03 §2）。
- **指標（ADR-018）:** reasonCode別の件数などの運用指標はE1-03で実装する。
- **未実施:** fast-checkによるproperty試験（自前の決定的PRNGで代用）、実tarball consumer、CI（いずれもA1-06）。
