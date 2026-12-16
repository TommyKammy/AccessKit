# ADR-038 | 一覧のQueryPlanの契約（contracts/11 §2の差分）と、planの集合を単体認可と一致させる規則

- Status: accepted（DOC-02、2026-12-16 PO決定）。起案: I1-02、2026-12-05
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-007（限定query plan）、ADR-002（pure core）、ADR-023（allow以外は同じ404）、ADR-032（保存値からsnapshotへの変換）、ADR-037（PostgreSQL・Kysely adapter）、03 §5、contracts/11 §1.2・§2、12 INV-05・INV-12

## Context

I1-02の受入はI02である。一覧で、認可をLIMITより前に適用する。未許可の行が、件数・順序・ページの位置に影響しない。

contracts/11 §2は`planAccess`と`QueryPlan`の型を示している。実装すると、その型には次の不足があった。

- **単体判定と一致させるのに要る情報がない:** `authorize`は、行の属性の型が違うとき（rank 1・3）と、候補の規則が参照する属性が欠けているとき（rank 7）に、errorを返す。errorはallowではないので、その行は一覧に出てはならない。しかし§2のplanには、属性の型も、どの属性が必要かも書かれていない。adapterが自分で推測すると、単体判定と食い違う。
- **`Condition`をそのまま出す:** `eqPrincipalId`を、計画の生成時に束縛するか、DB adapterで変換するかが、決まっていない（「束縛するか…変換」）。adapterごとに違うと、主体IDの扱いがずれる。
- **`reason: string`:** 自由な文字列である。単体判定の`ReasonCode`（固定の集合）と対応しない。
- **`unsupported`をcoreが返す場面がない:** strict/1の条件（eq・in・eqPrincipalId）は、すべてplanにできる。planにできないかどうかは、DBの型・NULL・collationを知るadapterだけが決められる。

ADR-007の追加条件（DOC-01）は、単体認可と一覧の意味論の一致を、実DBの取得結果まで含めて確かめることを求めている。

## Decision（提案）

### 1. 型（contracts/11 §2の差分）

```ts
export type PlanCondition =
  | { readonly field: string; readonly op: 'eq'; readonly value: Scalar }
  | { readonly field: string; readonly op: 'in'; readonly values: readonly Scalar[] };

export type QueryPlan =
  | { readonly status: 'deny' | 'error'; readonly reasonCode: ReasonCode }
  | { readonly status: 'ok'; readonly tenantId: string; readonly subjectType: string; readonly action: string;
      readonly attributes: readonly { readonly name: string; readonly type: AttributeType }[];
      readonly requiredAttributes: readonly string[];
      readonly anyGrant: readonly (readonly PlanCondition[])[];
      readonly noDeny: readonly (readonly PlanCondition[])[];
      readonly accessEpoch: string; readonly policyRef: PolicyRef; readonly catalogRef: CatalogRef; readonly principalId: string };

export declare function planAccess(compiled: CompiledPolicy, principal: PrincipalSnapshot, subjectType: string,
  action: string, expectedAccessEpoch: string): QueryPlan;
```

§2からの差分は次のとおりである。

| 項目 | §2 | この案 | 理由 |
|---|---|---|---|
| 条件の型 | `Condition` | `PlanCondition`（eq・inだけ） | `eqPrincipalId`は、coreが計画の生成時に`eq`（主体のID）へ束縛する。adapterは主体を知らなくてよい |
| `action` | なし | あり | ログと照合のため。どのactionのplanかを、plan自体が示す |
| `attributes` | なし | catalogの属性名と型（catalogの順） | 行の属性の型が違えばerror（rank 1・3）。adapterは、この型で保存値の妥当性を判定する |
| `requiredAttributes` | なし | 候補の規則（denyとgrant）が参照する属性（catalogの順） | どれかが欠けた行はerror（rank 7）。adapterは、これらの列のNULLを除く |
| 拒否 | `status: 'deny' \| 'unsupported' \| 'error'; reason: string` | `status: 'deny' \| 'error'; reasonCode: ReasonCode` | coreは、strict/1の条件をすべてplanにできる。`unsupported`はadapterの答えにする（§4） |

planは深くfreezeする。呼出し側の値（主体のroles等）を共有しない。`planAccess`は例外を投げない。

### 2. 判定の順序（contracts/11 §1.2と同じ）

行に依存しない検査は、`authorize`と同じ順で行う。

| rank | 内容 | 結果 |
|---|---|---|
| 1 | 主体・type・action・epochの形と上限 | error `INVALID_INPUT` / `LIMIT_EXCEEDED` |
| 2 | compileしたpolicyと、providerのversion | error `INVALID_POLICY` |
| 3 | typeとactionが登録済みか | error `INVALID_INPUT` |
| 4 | `expectedAccessEpoch` | deny `STALE_CONTEXT` |
| 5 | policyのtenantと主体のtenant | deny `TENANT_MISMATCH` |
| 6 | `active`・`membershipActive` | deny `INACTIVE` |

候補の抽出は`authorize`と同じである（kind、登録済みのrole、action、type。`roles: []`はmandatory denyだけ）。そのあと次のように決める。

- 条件のない候補denyが1つでもある: deny `MANDATORY_DENY`（どの行もdenyか、属性の欠落でerrorになる。どちらもallowではない）。
- 候補grantがない: deny `NO_GRANT`。
- それ以外: `ok`。行に依存するrankは、planの各項目になる。

| rank | 内容 | planの項目 |
|---|---|---|
| 3（行） | 行の属性が、catalogの型を持つ | `attributes` |
| 5（行） | 行のtenant | `tenantId` |
| 7 | 候補の規則が参照する属性がある | `requiredAttributes` |
| 8 | 候補のmandatory deny | `noDeny` |
| 9 | 候補のgrant | `anyGrant` |

planはcompileした規則そのものから作る。providerは呼ばない（providerは1行ずつ照合するものである）。

### 3. planの集合（正本の定義）

行（`ResourceSnapshot`）がplanの集合に入るのは、次のすべてを満たすときだけである。`deny`・`error`のplanの集合は空である。

1. 行のtenantが`tenantId`、typeが`subjectType`である。
2. 行のどの属性も、`attributes`に登録されていて、その型の値である（整数は安全な範囲。文字列は2,048 UTF-8 bytes以下）。
3. `requiredAttributes`の属性が、すべてある。
4. `anyGrant`のどれかのAND群が一致する（空のAND群は真）。
5. `noDeny`のどのAND群も一致しない。

**不変条件:** 同じcompile済みpolicy・主体・action・`expectedAccessEpoch`で、行がplanの集合に入ることと、`authorize`がallowを返すことは同値である。

試験は、この定義から書いた評価器（`test/support/plan-evaluator.mjs`。coreとコードを共有しない）で行う。

### 4. adapterの規則（参照ホストのSQLite。PostgreSQLはADR-037）

adapterは、planを1つのWHERE句にする。そのWHERE句が選ぶ行は、ホストの単体経路（保存値→snapshot→`authorize`）がallowする行と、ちょうど同じでなければならない。

- **識別子:** 列名は、ホストの固定のmappingからだけ取る。値はすべてparameter bindする。requestやplanの値をSQLの文字列にしない。
- **3値論理:** `requiredAttributes`の列は`IS NOT NULL`にする。そのため、denyの否定（`NOT (…)`）がNULLに出会わない（03 §5「NULLでNOTがunknownになる場合」が起きない）。
- **保存値の妥当性:** 各属性の列について、NULL（欠落）か、snapshotへの変換後にcatalogの型になる値だけを通す（ADR-032の変換規則）。SQLiteでは`typeof`で保存の型を確かめる。
- **NUL byte:** 文字列の属性にNUL byteを含む行は、単体の経路でも一覧のSQLでも不正（error）にそろえる。SQLiteの読込みはNULの扱いが版によって違い、SQLは全bytesで比べるためである（ADR-032 §4、PR #20のレビュー）。
- **IDとtenant:** IDは、`authorize`がrank 1で受ける形だけを通す。SQLiteの`length()`・`GLOB`はTEXTのNUL byteの手前までしか見ないので、NULを含むIDを先に除く（PR #20のレビュー）。tenantは`tenantId`と等しい行だけ。
- **比較:** 文字列はbyteで比べる（SQLiteでは`COLLATE BINARY`）。列に別のcollationが宣言されていても、大小文字を同一視しない。
- **対応できないplan:** 型の合わないmapping、未知の演算子、型の合わない値、空のgrant集合は`unsupported`にする。一覧を拒否し、無条件の検索にはしない。
- **mappingにない必須属性:** その属性は、どの行のsnapshotにもない（欠落）。集合は空である（WHERE句は偽）。

03 §5は「全条件fieldはDB上のNOT NULLか型/欠落意味論を明示し」としている。この案は、後者（欠落の意味論を明示する）の方法を取る（2026-12-05 PO決定。§PO決定）。NULLの列は欠落であり、`requiredAttributes`の属性が欠落した行はerrorなので、一覧に出さない。NOT NULLでない列も、そのため適用できる。

### 5. 一覧の経路（参照ホスト）

planは、一覧の行を選ぶためだけに使う。行ごとの判定と開示fieldsは、単体の経路（`enforceRead`）で決める（contracts/11 §2「planを使用した事実だけで業務APIの最終認可を省略しない」）。

- 選んだ行を、1行ずつ`enforceRead`で読む（load・authorize・protect・final check）。
- 1行でも届けられなければ、ページ全体を拒否する（503）。planとauthorizeの不一致は内部検知としてログに残す（行の位置だけ。IDは書かない）。部分的なページは返さない（03 §5「不一致はwhole pageを拒否」）。
- 応答の直前に、ページの各行を読み直し、認可したときのresource versionのままであることを確かめる（03 §4、INV-11。後の行を読む間に変わった行を、古い判定で送らない）。そのあと、sessionが有効で、policyとepochがplanと同じであることを確かめる。違えばplanから1回だけ作り直し、それでも違えば拒否する（PR #20のレビュー）。
- 総件数は返さない。cursorはI1-03で扱う。

## Alternatives

- **§2のまま（`Condition`、属性情報なし）:** adapterが型と欠落の意味論を推測する。rank 1・3・7のerrorの行が一覧に出る。却下。
- **NOT NULLでない列の条件をunsupportedにする:** 安全だが、NULLを欠落として持つホスト（参照ホストの`owner_id`）で一覧が使えない。欠落の意味論を明示すれば、同じ安全性で適用できる。採らない（2026-12-05 PO決定。§PO決定）。
- **planだけで一覧を返す（行ごとの`authorize`をしない）:** adapterの誤りが、そのまま漏えいになる。却下。
- **一覧を後フィルタにする:** 件数・cursor・ページの位置から漏れる（ADR-007）。却下。

## Security invariants

INV-05（欠落属性はerror）、INV-12（一覧・件数・cursorから漏らさない）、INV-02（tenant分離）

## Compatibility

coreの公開APIに`planAccess`・`QueryPlan`・`PlanCondition`を加える（追加だけ）。I1-03で、`ok`のplanに`disclosedFields`を加えた（[ADR-039](ADR-039-list-cursor-and-filter.md)。追加だけ）。contracts/11 §2の型とは、上の表の点で違う。凍結したパック（`docs/plan/v0.1/`）は編集しない。この差分の正本はこのADRと、`packages/core/test/contract.typetest.ts`の型の検査である。

## PO決定（2026-12-05）

- **NOT NULLでない列への適用:** 03 §5に従う。ADR-007の追加条件（DOC-01）の「NOT NULLでない列の条件は適用不能として一覧を拒否する」は、03 §5の「全条件fieldはDB上のNOT NULLか型/欠落意味論を明示し、NULLでNOTがunknownになる場合は適用不能として拒否する」と読み替える。
  - 欠落の意味論を明示したadapter（§4: NULLは欠落、`requiredAttributes`の列は`IS NOT NULL`）は、NOT NULLでない列にも適用してよい。
  - 欠落の意味論を明示できないadapter、またはNULLでNOTがunknownになるadapterは、そのplanを`unsupported`にする。
- ADR-038自体の採否は、引き続きPOが決める（proposed）。

## Verification evidence

I1-02（[記録](../measurements/I1-02-restricted-query-plan.md)）:

- coreの単体試験と性質試験: planの集合と`authorize`の一致（CASLと参照provider）。
- 型の緩いSQLiteの表での性質試験: WHERE句の選ぶ行・COUNT・ORDER BY id LIMIT kが、単体経路のallowと一致する。
- 参照ホストの一覧の試験: ページが、単体GETの本文を並べたものと同じ。
- 欠陥注入: adapter・一覧の経路で20通り（すべて検出）、coreで11通り（9通りを検出。残り2通りは等価な変更）。

## Rollback

`planAccess`を公開APIから外し、一覧の経路を削除する。単体の経路は変えていないので影響しない。
