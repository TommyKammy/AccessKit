# I3-02a | Shadow Evaluation と Dual Enforcement の参照実装（PostgreSQL）

- 実施日: 2026-12-08 JST
- ブランチ: `i3/02a-shadow-dual`（main `cdc5abd`の上）
- 位置付け: I3-02（既存業務ホストへの適用、DOC-01 §5 D17）の最初のdelta。既存業務ホストはこのpublicリポジトリの外にあるので、2段階の形をADRとPostgreSQLの試験側の参照実装で決める（PO決定、2026-12-08）。既存業務ホストへの適用は、その形に従う
- 受入: D17の2段階を、実PostgreSQLで次のとおり確かめる
  - Shadow Evaluationでは、既存ホストの応答と書込みが、既存ホストだけの場合と同じ。AccessKitが失敗しても変わらない。差異だけを、値を含めずに記録する
  - Dual Enforcementでは、両者がallowのときだけ許す（ORしない）
- 関係: ADR-054（新規）、ADR-045、ADR-037、ADR-039、INV-01、INV-11、INV-12、INV-14
- 追記（I3-04b、2026-12-16）: dualの一覧のcursorを既存ホストの条件に束縛する処理は、製品の`@accesskit/plan-kysely/list`（`src/list.ts`）に移した（ADR-055 P2、[I3-04bの記録](I3-04b-list.md)）。その欠陥1件は、`src/list.ts`を対象に書き直した（`scripts/faults/I3-02a.mjs`）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Kysely 0.29.9、pg 8.23.1（試験だけ）、PostgreSQL 17.12（公式イメージ、I3-01aと同じdigest）

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `docs/adr/ADR-054-shadow-evaluation-and-dual-enforcement.md`（新規） | 2段階の決定（提案） |
| `packages/plan-kysely/test/pg-shadow.mjs`（新規） | 既存ホストの代役（§2）、2段階の読取り・一覧・更新（§3） |
| `packages/plan-kysely/test/shadow.pg.mjs`（新規、11件） | §5 |
| `packages/plan-kysely/test/pg-list.mjs` | `listPage`に任意の`host`（既存ホストの条件。cursorはそれに束縛） |
| ADR | ADR-045（ADR-054への追記）、README |

製品パッケージ（`src/`）、契約、fixtureは変えていない。依存も増やしていない（lockfileの変更なし）。

## 2. 既存ホストの代役（`pg-shadow.mjs`）

ticketの既存ホストの代役である。差異が出るように、ticketのpolicy（fixture）とわざと違う規則と、自分のデータを持つ。

- **自分のデータ:** 表`ticket_assignees`（担当の割当て）。
  - 追加と削除だけで、変更はtriggerが拒否する。
  - 追加・削除のたびに、triggerが同じ文でその主体のepochを進める（ADR-045 §2と同じ）。
  - tenantのRLSを持つ。
- **規則:**

| 主体 | 読取り | 更新 | policy（AccessKit）との違い |
|---|---|---|---|
| agent | すべて（restrictedも） | closed以外 | restrictedは、AccessKitのmandatory denyで拒否 |
| employee | 自分の物と、割り当てられた物 | なし | AccessKitは割当てを知らない |
| L1（service） | open | なし | AccessKitのfieldはIDと題だけ。既存ホストはstatusも出す |
| auditor | なし | なし | AccessKitは、resolved・closedでpriority 1の物を許す |

  - 有効でない主体、tenantの有効なmemberでない主体は拒否する。
  - 既存ホストの応答のfieldは、ID・題・status。
- **2つの形:** 1行の判定`hostCheck`と、一覧の条件`hostListClause`（SQL）。同じ行を選ぶことを試験で確かめる（§5）。

## 3. 2段階の形

| 経路 | shadow（既存ホストが決める、AccessKitは記録だけ） | dual（両方がallowのときだけ） |
|---|---|---|
| 単体の読取り（`readTicket`） | 既存ホストの判定とfield。AccessKitは同じtransactionの同じsnapshotと行で、savepointの下で評価 | 両方の判定。fieldはAccessKitのもの。判定の後に行のversionとsnapshotを読み直し、どちらかが違えば1回だけ判定し直す |
| 一覧（`listTickets`） | 既存ホストの条件とキーセット。AccessKitは各行の`authorize`と、planの句をページのIDの今の行にversionと一緒に当てる1文（savepointの下）。versionが変わった行は、planとの比較から外す | `listPage`（I3-01dのbatched）に既存ホストの条件を渡し、planの句とANDで結んでLIMITの前に置く |
| 更新 | `shadowUpdate`: 既存ホストのロック・判定・書込み。AccessKitはロックの後に評価し、receiptもeventも書かない | `dualUpdate`: `updateTicket`（I3-01b・c）の再確認で、両方の判定。AccessKitのallowは、変更するfieldがすべてその判定のfieldにあるときだけ。evidence・receipt・eventはAccessKitのもの |

- **合成（`admits`）:** shadowは既存ホストの結果、dualは両方のAND。それ以外の段階は例外にする。
- **AccessKitの結果の正規化:** 次は、どれも`error`として扱う。allowにはならない。
  - 文字列の`outcome`を持たない結果。
  - 例外。
  - 失敗したSQL。
- **savepoint:** PostgreSQLでは、失敗した文がtransactionを中断させる（以後の文は拒否される）。shadowでは、AccessKitの文を`savepoint accesskit_shadow`の下で行う。失敗すれば、そこまで戻して既存ホストのtransactionを続ける。§6の欠陥注入で、これを外すと試験が失敗することを確かめた。

## 4. 差異の記録

ADR-054 §4の形である。項目は次のとおり。

- 経路、段階、resource type、ID、主体のID、action。
- 両方の結果。
- 両方がallowのときは、片方だけのfieldの名前。

一致したとき、両方が拒否するときは記録しない。shadowの一覧では、planの句と`authorize`が違う行を`plan_mismatch`として記録する（この試験では0件）。

試験で出た差異の種類と例:

| 主体 | 例 | AccessKit | 既存ホスト | 種類 |
|---|---|---|---|---|
| agent | restrictedのticket | 拒否（mandatory deny） | allow | 既存ホストだけがallow |
| employee | 割り当てられた、他人のticket | 拒否 | allow | 既存ホストだけがallow |
| auditor | resolved・closedでpriority 1 | allow | deny | AccessKitだけがallow |
| L1 | openのticket | allow（ID・題） | allow（ID・題・status） | field（`hostOnly: ['status']`） |
| agent | restrictedでないticket | allow（`internalNote`も） | allow | field（`accesskitOnly: ['internalNote']`） |

## 5. 試験（`pnpm run test:postgres`、62件中62件pass。うちI3-02aの新規11件）

### `shadow.pg.mjs`（11件）

| 試験 | 確かめること |
|---|---|
| 合成 | shadowは既存ホストの結果、dualはAND。AccessKitの結果（allow・理由コード・deny・error）と既存ホストの結果（allow・deny・error）の全組合せ。ORや未知の段階は例外。`differenceOf`の各場合 |
| 既存ホストの2つの形 | 5人の主体それぞれで、`hostCheck`がallowの行と、`hostListClause`のSQLが選ぶ行が同じ（ID順） |
| 単体の読取り | 4人の主体 × 全60行と存在しないID。shadowの応答は、既存ホストだけの場合（`hostCheck`と既存ホストのfield）と同じ。dualは、両方がallowのときだけAccessKitのfieldで応答する。記録は、独立に計算した差異と完全に一致する（shadowとdualで同じ）。記録に行の値（題・status）がなく、決めた項目だけ。差異の4種類がそれぞれ出る |
| AccessKitの失敗 | 例外・失敗したSQL（`select 1 / 0`）・形の違う結果の3種類。shadowの読取りと一覧は、既存ホストだけの場合と同じで、記録は`error`。dualの読取りは拒否 |
| 一覧 | 4人の主体で、7件ずつのページをたどる。shadowは既存ホストの一覧（ID順）と同じで、各行の差異の記録が独立の計算と一致する。`plan_mismatch`は0件。dualは両方が許す行（積）と同じ。満ちたページは7件ちょうど（LIMITの後で除いていない） |
| 既存ホストのデータとepoch | 割当ての追加・削除で、その主体のepochが進む。割当ての変更は拒否される。dualの一覧のcursorは、追加の後に`invalid_cursor`。既存ホストの条件のない一覧では、そのcursorを使えない。追加の後、shadowは割り当てたticketを既存ホストの判定で返し、差異を記録する。dualは拒否する。他のtenantの割当ては読めない |
| 更新 | shadow: 既存ホストの判定のとおりに確定・拒否する。AccessKitのSQLが失敗しても確定する。receiptもeventも増えない。記録は2件（closed: AccessKitだけがallow。restricted: 既存ホストだけがallow）。dual: closed・restricted・両方の拒否・AccessKitの例外は、どれも拒否。両方がallowの1件だけが確定し、receiptとeventが1件ずつ増える |
| dualの読取りの確認 | 判定の後、確認の前に、membershipの無効化をcommitする。古い判定では答えず、新しいsnapshotで判定し直して拒否する |
| dualの読取りの確認（行、PR #43のレビュー） | 判定の後、確認の前に、L1が読むopenのticketを閉じてcommitする（versionが進み、epochは進まない）。古い行では答えず、閉じた行で判定し直して拒否する |
| shadowの一覧と行の変更（PR #43のレビュー） | 既存ホストがページを読んだ直後に、ページのopenのticketを閉じてcommitする。ページは既存ホストが読んだままで、`plan_mismatch`は記録されない（変わった行はplanとの比較から外す）。その行の差異の記録は、読んだ行のとおり |
| 更新のfield（PR #43のレビュー） | agentの更新のfieldを`title`だけにしたpolicy。dualでは、statusの変更、titleとstatusの変更は拒否され、ticketは変わらない。titleだけの変更は確定する。記録はAccessKitの`fields`と既存ホストのallow。shadowでは既存ホストの書込みが確定し、同じ差異を記録する |

## 6. 欠陥注入

`pg-shadow.mjs`と`pg-list.mjs`に欠陥を1つずつ注入し、`shadow.pg.mjs`を走らせた（`node packages/plan-kysely/test/run-postgres.mjs --run packages/plan-kysely/test/shadow.pg.mjs`）。19件すべてを検出した。最初の16件はその時点の8件の試験に対して、PR #43のレビューで足した3件は11件の試験に対して注入した。

| 欠陥 | 失敗した試験の数 |
|---|---|
| shadowをORにする | 2 |
| dualをORにする | 5 |
| dualの応答を既存ホストのfieldにする | 1 |
| savepointを外す（AccessKitの失敗したSQLがtransactionを中断させる） | 2 |
| shadowでAccessKitの`error`を拒否にする | 1 |
| fieldの差異を記録しない | 2 |
| 記録に題を入れる | 1 |
| dualの読取りの確認（epoch）を外す | 1 |
| dualの一覧に既存ホストの条件を渡さない | 1 |
| dualの一覧のcursorを既存ホストの条件に束縛しない | 1 |
| 既存ホストの一覧の条件から割当てを外す | 2 |
| 割当てのtriggerがepochを進めない | 1 |
| shadowの更新をAccessKitの判定に従わせる | 1 |
| dualの更新をORにする | 1 |
| 形の違うAccessKitの結果をallowにする | 2 |
| shadowの更新でeventを書く | 1 |
| dualの読取りの確認で行のversionを見ない（PR #43のレビュー） | 1 |
| shadowの一覧で、変わった行もplanと比べる（同） | 1 |
| 更新で、変更するfieldがAccessKitのfieldに含まれるかを見ない（同） | 1 |

検出されなかった変形が1つある。dualの更新を「既存ホストの結果だけ」にしても、`updateTicket`がevidenceのない許可を拒否する。AccessKitが許さないとき、evidenceはないので、拒否になる。試験は全件passした（害のない変形）。「OR」の変形は、AccessKitが許してevidenceがある場合に確定するので、検出した。

注入はscratchpadのscriptで行い、各回の後に元のファイルに戻した。最後の`git status`で、注入の残りがないことを確かめた。

**再現（I3-03b）:** `pnpm run faults -- I3-02a`（`scripts/faults/I3-02a.mjs`）。元のscriptは失われたので、上の表から今のコードに対して書き直した。I3-03bの時点で、19件を検出し、害のない変形1件は等価として見逃した。失敗した試験の数は、その後に試験が増えたので、上の表より多いものがある。I3-03cで、dualの読取りの確認を`pg-recheck.mjs`の呼出しに書き直したので、それに当たる2件の置き換えを合わせた（検出の数は同じ）。

## 7. 検証

| コマンド | 結果 |
|---|---|
| `pnpm run test:postgres` | 62件中62件pass（I3-01aの8件、I3-01bの13件、I3-01cの21件、I3-01dの9件、I3-02aの11件）。コンテナは残っていない |

## 8. 引継ぎ（既存業務ホストへの適用、I3-02の次のdelta）

既存業務ホストで、この形に従って次を行う。publicリポジトリの外の作業である。

1. 既存の認可を、型とactionごとに`check`と`listClause`の2つの形にする。比較の報告で、2つが一致することを確かめる。
2. 既存の認可のデータの変更で、主体のepochを進める（trigger）。
3. 段階の設定（型 × action）。要求の値からは選ばせない。
4. shadowで、AccessKitの評価をsavepointの下に置く。差異の記録の送り先と指標を決める。
5. 一覧の最初のページの計画を確かめる（I3-01d）。
6. ADR-054 §5の材料を揃えて、POがdualへ進むかを判断する。

## 9. 安全上の残余リスク

- **shadowは要求の経路を遅くする:** AccessKitの評価は、要求と同じtransactionで行う。同じ状態で比べるためである（ADR-054 Alternatives）。評価の時間の上限（中断して`error`にする）は、ここでは決めていない。既存業務ホストで計測して決める。
- **一覧の差異は片側だけ:** shadowの一覧で記録できるのは、既存ホストが出した行の差異だけである。AccessKitだけが許す行は、比較の報告でしか見えない。
- **代役は1つの型だけ:** 既存ホストの規則と割当ての表は、この試験のための代役である。既存業務ホストの規則の形（複数の表、外部のサービス）では、`check`と`listClause`の一致を、そのホストで確かめる必要がある。
- **差異の量:** fieldの差異（例: agentの`internalNote`）は、行ごとに出る。既存業務ホストでは、記録が多くなりうる。種類ごとの集計（指標）で見る前提である。
- **ADR-054はproposed:** 採否はPOが決める。
