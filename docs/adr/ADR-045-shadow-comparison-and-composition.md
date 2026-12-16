# ADR-045 | 既存ホストの認可とのAND合成、差異の記録、比較の報告（shadow比較）

- Status: accepted（DOC-02、2026-12-16 PO決定）。起案: I1-08c、2026-12-05
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 05 §2（AND合成、ORしない、差異はレビュー）、ADR-033 §2（外部PDPはAND合成）、ADR-044（projectごとのmember一覧はpolicyに入れない）、ADR-016（epoch）、ADR-038・ADR-039（一覧planとcursor）、12 INV-01・INV-11・INV-12・INV-14、受入I02

## Context

05 §2は、移行のときの比較を次のように決める。

- 両エンジンがallowのときだけallowにする。
- 新エンジンがallowでも、既存がdenyなら拒否する。既存がallowでも、新エンジンがdeny・errorなら拒否する。
- 差異は記録してレビューする。両者の結果をORしない。現行の認可を無断で置き換えない。

第二fixture（ADR-044）では、projectごとのmember一覧をAccessKitのpolicyに入れない。それは既存ホストの認可として残る。

参照ホストの経路は3つある。単体の読取り、一覧（planをSQLにし、各行を単体の経路で読む。不一致はページ全体を拒否: ADR-038）、更新（書込みロックの下で再確認: ADR-040）である。どの経路でもAND合成になるように、合成する場所を決める。

## Decision（提案）

### 1. 既存ホストの認可の形（descriptorの`hostAuthorization`）

型のdescriptor（resources.mjs）に、任意で次の2つを持たせる。

- `check({ principal, action, row })`: 1行への既存ホストの判定。`'allow'`か`'deny'`を返す。それ以外の値と例外は`'error'`として扱う。
- `listClause({ principal, action })`: 同じ読取りの規則を、その表の行の条件（SQLと束縛値）にした物。一覧のない操作では`undefined`を返す。
  - SQLはホストが書く。要求やplanから作らない。

2つは同じ行を選ばなければならない。違えば、一覧の行が単体の経路で拒否され、ページ全体が拒否される（安全側）。比較の報告で確かめる（§4）。

### 2. 合成する場所

| 経路 | 場所 | 理由 |
|---|---|---|
| 単体の読取り（GET、一覧の各行、receiptの項目、更新の応答の項目） | 最終確認。epochとversionを確かめた後に、読み直した行と今のsnapshotで`check` | 応答の直前で、判定と同じ状態（epochが一致）の上で決める。allow以外なら、封印したbytesを出さない（404） |
| 一覧 | `listClause`を、planのWHEREとANDで結び、filter・ORDER BY・LIMITの前に置く（plan-sql.mjs） | 後で除くと、ページが短くなり、continuationが既存の拒否に影響される（I02）。SQLで除けば、拒否される行はページの場所を取らない |
| 更新 | transactionの再確認（書込みロックの下）で、AccessKitの判定と`check`の両方 | 確定の直前に、同じsnapshotと行で決める。どちらかが拒否すれば`denied`で、何も書かない |

- **fieldはAccessKitが決める:** 既存ホストは操作の可否だけを決める。応答の投影と更新のfieldは、AccessKitの判定のままである。
- **既存ホストのデータもepochで守る:** 既存ホストの認可のデータ（`project_members`）は、追加と削除だけで、変更しない。
  - 追加・削除のたびに、triggerが同じ文でその主体のepochを進める。
  - 既存ホストの側の変更も、最終確認・cursor・更新のtransactionで古いと分かる。他の主体のepochは動かない（I10）。

### 3. 差異の記録

要求の経路で判定が違ったとき、ホストのログに`result: "shadow_diff"`を1件出す。

- **項目:** resource typeとID、主体のID、action、AccessKitの結果（`allow`か理由コード）、既存ホストの結果（`allow`・`deny`・`error`）。
- **値は出さない（INV-14）:** IDはeventのscopeと同じ不透明IDである。
- **読取り:**
  - AccessKitがallowで、最終確認の`check`がallow以外なら記録する。GET・receiptの項目・更新の応答の項目で同じ（PR #28のレビュー）。
  - AccessKitが行への判定で拒否し（epochの古さ・期限・中断・ホストのエラーは除く）、loadした行への`check`がallowなら記録する。後者の`check`は記録のためだけで、応答は変わらない。
- **更新:**
  - transactionで、AccessKitがallowで`check`が拒否したら記録する。
  - AccessKitが判定の段階で拒否し、`check`がallowなら記録する。
- **一覧:** 行はSQLで合成済みなので、行ごとの差異は出ない。一覧の差異は、比較の報告で見る。
- **一致したとき**（両方allow、両方拒否）は記録しない。

### 4. 比較の報告（`compareAccess`）

運用者のための道具で、HTTPには出さない。

- **入力:** tenant、主体、action。DBを読取り専用で開く。
- **全行について、AccessKitの`authorize`と`check`を比べる。** 次を返す。
  - 両方が許す行。
  - AccessKitだけが許す行。
  - 既存ホストだけが許す行。
  - 結果ごとの件数。
- **読取りでは、一覧の形も比べる:**
  - AccessKit: planのSQL（whereOf）の行と、`authorize`のallowの行。
  - 既存ホスト: `listClause`の行と、`check`のallowの行。
  - 違えば`listConsistent: false`と、そのIDを返す。
- 結果は行と主体のIDだけを含み、fieldの値を含まない。

## Alternatives

- **ORにする（どちらかがallowなら許す）:** 05 §2が禁じる。新旧のどちらかの穴が、そのまま開く。
- **既存ホストだけを強制し、AccessKitは記録だけ（観察）:** 05 §2は移行時をAND合成とする。導入の前の比較は、要求の経路を変えずに比較の報告（§4）で行える。
- **一覧を後で除く:** ページの件数とcontinuationが、既存の拒否の数に影響される（I02）。
- **既存ホストの判定をPDP（RuleMatchProvider）に入れる:** ADR-033 §2が禁じる。外部の判定は、ホストがAND合成する。
- **差異をDBの表に残す:** 要求ごとの書込みが増える。今はログと比較の報告で足りる。件数を指標にする（I1-08d）。

## Security invariants

- INV-01: 既存ホストの判定の例外や不明な値は`error`で、拒否になる。`listClause`がない一覧は提供しない。
- INV-11: 既存ホストのデータの変更はepochを進める。最終確認は、判定と同じepochの状態で`check`を行う。
- INV-12: 一覧の行は、planと既存ホストの条件の両方を満たす。LIMITの前に絞る。
- INV-14: 差異のログと報告は、IDと結果だけを含む。

## Compatibility

- `hostAuthorization`のない型（Ticket）は変わらない。既存の試験は、変更なしでpassする。
- 表`project_members`を加える（新しいDBで作る）。`pageQueryOf`は任意の`host`を受ける。

## Verification evidence

I1-08c（[記録](../measurements/I1-08c-shadow-and-composition.md)）。実loopback HTTPと実SQLiteでの合成と差異の記録、比較の報告、条件と行の判定の一致（全組合せ）、欠陥注入。

## Rollback

descriptorに`hostAuthorization`を渡さなければ、合成は行われない（I1-08bと同じ）。

## 追記（I3-02a、2026-12-08）

既存業務ホストへの適用（I3-02、D17）では、このADRのAND合成を2段目（Dual Enforcement）とし、その前に、既存ホストの結果を変えずにAccessKitを記録だけで評価する段階（Shadow Evaluation）を置く。Alternativesで退けた「既存ホストだけを強制し、AccessKitは記録だけ（観察）」を、D17により最初の段階として採る。題の「shadow比較」は、このADRではAND合成を指す。詳しくは[ADR-054](ADR-054-shadow-evaluation-and-dual-enforcement.md)。
