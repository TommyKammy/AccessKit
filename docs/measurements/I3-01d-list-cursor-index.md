# I3-01d | cursorの共有store、一覧のN+1、`COLLATE "C"`のindexと統計、10万行の計測（PostgreSQL）

- 実施日: 2026-12-07 JST
- ブランチ: `i3/01d-list-cursor-index`（main `fcd4f55`の上）
- 位置付け: I3-01の4つ目のdelta。I3-01cから分けた（PO決定、2026-12-07）。I1-03 #2（cursorの共有store）、I1-08e §3.4・§8 #3（一覧のN+1）、I3-01a #4（`COLLATE "C"`のindexと10万行）を引き継ぐ
- 受入: ADR-039のcursorの規則が、複数のprocessで共有するstoreでも成り立つこと。一覧の1ページの形を、実PostgreSQLの10万行で計測して決めること（I1-08e §3.4）。08 §2のDB一覧（10万行、100件のページ、同一tenantのfilter、適切なindex、単体一致確認込みでp95 100 ms以下）を、PostgreSQLのadapterで確かめること
- 置き場所（I3-01cのPO決定と同じ）: 製品APIは増やさない。どれもホストの表に依存するので、試験側の参照実装にする（`pg-cursor.mjs`、`pg-list.mjs`）。I3-02はその形に従う
- 関係: ADR-037、ADR-039、ADR-047、ADR-007、ADR-038、INV-11、INV-12、INV-14
- 追記（I3-04a、2026-12-16）: `pg-cursor.mjs`は、製品の`@accesskit/plan-kysely/cursor`に移した（ADR-055 P1、[I3-04aの記録](I3-04a-cursor-store.md)）。以下は2026-12-07の時点の記録である
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Kysely 0.29.9、pg 8.23.1（試験だけ）、PostgreSQL 17.12（公式イメージ、I3-01aと同じdigest）

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/plan-kysely/test/pg-cursor.mjs`（新規） | cursorの共有store（§2） |
| `packages/plan-kysely/test/pg-list.mjs`（新規） | 一覧の1ページ（batchedとper_row）、一覧のindexと統計（§3、§4） |
| `packages/plan-kysely/test/list.pg.mjs`（新規、9件） | §6 |
| `packages/plan-kysely/bench/list.mjs`（新規）、`pnpm run bench:postgres` | 10万行の計測（§5） |
| `packages/plan-kysely/test/run-postgres.mjs` | `--run <script>`: 試験の代わりに、使い捨てのコンテナでscriptを走らせる（計測用） |
| `packages/plan-kysely/test/pg-support.mjs` | `connect`の`count`: 送った文（BEGIN・COMMITを含む）を数える |
| `docs/measurements/I3-01d-list-bench-raw.json`（新規） | 計測のraw samples |
| ADR | ADR-037（I3-01dの部分）、ADR-039・ADR-047（PostgreSQLの読替え）、README |

製品パッケージ（`src/`）は変えていない。依存も増やしていない（lockfileの変更なし）。

## 2. cursorの共有store（`pg-cursor.mjs`）

SQLiteの参照ホストは、cursorの記録をprocessのメモリに持つ（I1-03）。発行したprocessでしか続けられない。ここでは記録を表`list_cursors`の行にする。

- **handle:** 32 byteの乱数（base64url、43文字）。SQLiteのホストと同じ。表はhandleを持たず、そのSHA-256を主キーにする。表を読める者（backup、replica、運用者）もcursorを使えない。
- **束縛:** tenant、主体、subject typeとaction、policyのdigestとrevision、access epoch、filter、sort、位置。SQLiteのホストと同じ項目。
- **期限:** DBの時計（`clock_timestamp()`）で決める（既定5分）。時計のずれたprocessどうしでも、cursorの終わりが一致する。
- **RLS:** 表にtenantのpolicy（I3-01bのticketsと同じ形、FORCE）。確認はセッションのtenantの中で行う。別のtenantのhandleは見つからず、未知のhandleと同じ`unknown`になる（記録は残る）。
- **大きさ:** 発行のたびに、そのtenantの期限切れを一定数（既定100）消し、主体ごとに古いものから消して上限（既定100）に収める。
  - SQLiteのホストは全体で上限を持つ（`maxCursors`）。共有storeで全体の上限にすると、1人の主体のcursorが他の主体のcursorを押し出せる。
  - 同じ主体の発行が並ぶと、互いの未commitの行が見えないので、並んだ数だけ上限を超えうる。次の発行で戻る。
  - 全tenantの期限切れの掃除は`sweepExpired`（tenantのpolicyに縛られない保守の役割で走らせる）。
- **拒否:** SQLiteのホストと同じ。
  - planの前: 記録がない（`unknown`）、期限切れ（`expired`、消す）、別の主体・tenant（`actor`、残す）、別のfilter（`filter`、残す）。
  - planの後: planが`ok`でない・主体・type・actionが違う（`plan`、消す）、epochかpolicyが違う（`stale`、消す）。

## 3. 一覧の1ページ（`pg-list.mjs`、N+1）

1ページは、セッションのtenantの中の1つのREAD COMMITTEDのtransaction（`withAuthzContext`。ticketsのRLSとplanがANDになる）。2つの読み方を実装し、比べた。

| 読み方 | 文 | 1ページ（100行）の文の数 |
|---|---|---|
| per_row（SQLiteのホストの形、I1-02） | planの句でIDを読む。各行をloadし、`authorize`で判定し、単体の読取りの最終確認として読み直す。ページの確認で全行をもう一度読む（versionとfilter） | 9 + 300（次のページは10 + 300） |
| batched | planの句で行そのものを読む。その1回の読取りから各行を`authorize`で判定する。ページの確認は1文（ページの行をまとめて読み直し、versionとfilterを比べる） | 10（次のページは11） |

どちらも、行の後にページの行（versionとfilter）と主体のsnapshotを読み直し、行は判定したversionのまま、epochは計画したものと比べる。違えば作り直す（1回、その後は`unavailable`）。数はBEGIN・COMMIT、`set_config`、snapshot（2回）、cursorの確認（次のページ）・発行（3文）を含む。最後のページはcursorを発行しない。

- **ページの確認（03 §4、INV-11）:** READ COMMITTEDでは、行を読んだ後に、別のtransactionがページの行の変更をcommitできる。例えばticketを閉じると、versionは進むが、どのepochも進まない。そのため、行の後の確認はepochだけでなく、ページの行のversionとfilterも比べる。
  - batchedは1文でまとめて読み直す。最初の版はepochだけを確かめていた（PR #42のレビュー）。
  - per_rowは、行ごとの読み直しとページの読み直しで確かめる。
  - §6の途中の変更・失効・有効化の試験が、それぞれを確かめる。
- **判定:** どちらも同じ`authorize`を、同じsnapshotと同じ列で呼ぶ。planの句が選んだ行を`authorize`が許さなければ、ページを拒否する（後から除かない、INV-12）。
- **policy（PR #42のレビュー）:** 呼出し側は、compileしたpolicyと、それを読んだ時のtenant policy epochを一緒に渡す。
  - ページは、tenantsの行がそのepochの間だけ判定する。snapshotを読んだ時、または行の後の確認で、epochが違えば（ページの途中の有効化）、ページを拒否する（`unavailable`、`policy_changed`）。
  - 同じpolicyで作り直さない。作り直すと、新しいepochの下で古いpolicyのまま行を判定してしまう。
  - ホストは有効なpolicyを読み直して、もう一度頼む。SQLiteのホストは、試行ごとにpolicyを読み直し、ページをそれと照合する（`samePolicy`）。
  - 主体のepochだけが違う場合は、同じpolicyで1回作り直す（主体の変更はpolicyを変えない）。

**決定（提案）:** batchedにする。§5のとおり、per_rowは10万行でp95が予算（100 ms）を超えた。

## 4. indexと統計

句は文字列を`COLLATE "C"`で比べ、並べる（ADR-037）。

- **主キーは使われない:** 試験のデータベースのcollationはC.UTF-8（libc）。主キー`(tenant_id, id)`はそのcollationなので、`COLLATE "C"`の比較と並びに使われない。どのページも、tenantの行を読んで並べる。
- **一覧のindex（`LIST_INDEXES`）:** `(tenant_id collate "C", id collate "C")`と、`eqPrincipalId`で比べる属性の`(tenant_id collate "C", owner_id collate "C", id collate "C")`（ADR-047 §2）。
- **indexだけでは足りない（統計、`LIST_STATISTICS`）:** 句は、`authorize`と一致させるための長さの確認を持つ（IDは1〜256 bytes、文字列は2,048 bytes以下: `octet_length(...)`）。
  - PostgreSQLは、知らない式の範囲を0.5%と見積もる。3万行の試験の表で、密な一覧（実際は約25,600行）を14行と見積もった。そのため、indexをたどるより、全行を読んで並べる方を選んだ。
  - IDと、mappingの各文字列の列の`octet_length`に、式の統計（`CREATE STATISTICS … ON (octet_length(col))`、PostgreSQL 14以降）を置き、ANALYZEすると、見積もりが実際に近くなり、indexを使う。
  - `checkMapping`は、indexと統計を確かめない。ホストの責任（I3-02で、ホストの表に置く）。

## 5. 10万行の計測（`pnpm run bench:postgres`）

### 5.1 条件

- **データ（固定のseed、I1-08e §3.1のticketsと同じ分布）:** org-aに100,000行、org-bに10,000行。ownerは100人のemployeeから。restrictedは4.8%（seedの結果）。statusはopen・resolved・closed、priorityは1〜4。作成は約0.5秒（計測に含めない）。作成の後に`VACUUM (ANALYZE)`。
- **経路:** アプリのロール（NOSUPERUSER・NOBYPASSRLS、ticketsのRLS）で`listPage`を呼ぶ。cursorでページを順にたどり（100件、共有store）、最後まで行けば最初から。1ページの時間は呼出しから結果まで（transaction、行の判定、epochの確認、cursorの確認と発行を含む）。HTTPと応答の保護（profile）は含まない（I1-08eは実loopback HTTPの応答の終わりまで。そのまま比べられない）。
- **回数:** データベースは1回作り、独立3 run（別process）で測る。batchedはwarm-up 100回の後に1000回、per_rowはwarm-up 20回の後に200回（1ページが約300文で遅いため）。全てのページが`ok`で100件以下であること（違えばrunの失敗）。
- **スキーマの3つの状態（親process、最初のページの計画と`EXPLAIN ANALYZE`の実行時間、batchedの100回）:** 主キーだけ、一覧のindexだけ（統計なし）、一覧のスキーマ（indexと統計）。3 runは一覧のスキーマで測る。

### 5.2 結果（`--raw docs/measurements/I3-01d-list-bench-raw.json`）

`bench:postgres: ok (3 runs)`、failures 0。PR #42のレビューでbatchedにページの確認の1文を足した後に測り直した値（raw samplesもこの実行の物）。

| scenario | 一覧 | batched p95（run 1 / 2 / 3、ms） | per_row p95（run 1 / 2 / 3、ms） | p99の最大（batched / per_row） | 1ページの文（batched / per_row） |
|---|---|---|---|---|---|
| `ticket.agent` | restricted以外の全部（約95%） | 7.626 / 8.019 / 7.957 | 129.179 / 127.592 / 124.303 | 8.806 / 149.721 | 11 / 310 |
| `ticket.agent.status` | agentのfilter`status=open`（約32%） | 7.245 / 8.673 / 8.199 | 132.975 / 119.315 / 124.759 | 10.663 / 225.073 | 11 / 310 |
| `ticket.employee` | 自分の行だけ（約1%） | 8.547 / 8.454 / 8.466 | 123.524 / 118.016 / 125.812 | 10.757 / 137.078 | 11 / 310 |
| `ticket.auditor` | resolved・closedでpriority 1（約16%） | 8.728 / 8.768 / 8.562 | 131.778 / 127.701 / 125.897 | 9.808 / 153.455 | 11 / 310 |
| `ticket.l1` | serviceのopen（約32%） | 8.948 / 8.083 / 8.166 | 122.019 / 126.235 / 125.224 | 10.281 / 137.602 | 11 / 310 |

- **batched:** 全scenario・全runで、p95は予算（100 ms）の内。最も遅いp95は8.948 ms、最大は19.541 ms。
- **per_row:** 全scenario・全runで、p95が予算を超えた（118〜133 ms）。中央値も112〜120 ms。時間はほぼ文の往復（310回）で決まる。SQLiteの参照ホストでは同じ形でp95が約10〜12.5 msだった（I1-08e §3.2。往復がprocessの中なので）。
- **文の数:** 1ページの文は、ページの大きさによらず一定。batchedは最初のページ10、次のページ11、最後のページ8（cursorを発行しない）。per_rowの最小（employee 193、auditor 169）は、最後のページの行が少ない時の数。
- **確認を足す前との比較:** 確認の1文を足す前の実行（同じ条件）では、batchedのp95は6.8〜10.1 ms、per_rowは117〜133 msだった。

### 5.3 スキーマの状態と最初のページの計画

| scenario | 主キーだけ | indexだけ（統計なし） | 一覧のスキーマ |
|---|---|---|---|
| `ticket.agent` | 並べ替え（並列のSeq ScanとSort）、25.5 ms | 同じ、25.6 ms | `tickets_list`をたどる、0.086 ms |
| `ticket.agent.status` | 並べ替え、12.8 ms | 同じ、12.7 ms | `tickets_list`、0.084 ms |
| `ticket.employee` | 並べ替え、6.7 ms | `tickets_owner_list`のbitmapと約1,000行の並べ替え、1.173 ms | `tickets_owner_list`をたどる、0.139 ms |
| `ticket.auditor` | 並べ替え、10.6 ms | 同じ、11.0 ms | `tickets_list`、0.152 ms |
| `ticket.l1` | 並べ替え、13.3 ms | 同じ、12.8 ms | `tickets_list`、0.084 ms |

時間は最初のページの文の実行時間（`EXPLAIN ANALYZE`）。

- 主キーだけでは、どのscenarioもtenantの行を読んで並べる。
- indexを足しても、統計がなければ、ownerの条件を持つemployee以外は並べ替えのまま（§4）。
- 一覧のスキーマでは、どのscenarioもindexをたどって101行で止まる。
- employeeの計画は実行ごとに変わった。1回目の実行では、一覧のスキーマでもbitmapと並べ替え（1.1 ms）、indexだけの状態ではindexをたどる計画だった。約1,000行の一覧では2つの計画の費用が近く、どちらもtenantの全行は読まない。
- 各状態の100回のbatchedのp95（ms）は、主キーだけで21〜46、indexだけで7.3〜61、一覧のスキーマで7.5〜8.3。回数が少なく、作成直後でぶれが大きいので、参考に留める。

### 5.4 判断

- **N+1（I1-08e §3.4の「計測して決める」）:** PostgreSQLのadapterでは、1ページをbatchedにする。per_rowの約300往復は、同じ機械のloopbackのコンテナでも予算を超える。
- **08 §2のDB一覧:** batchedと一覧のスキーマで、10万行・100件のページ・同一tenantのfilter・単体一致確認（行ごとの`authorize`とページの確認）込みで、p95は予算の内（最大8.9 ms）。

## 6. 試験（`pnpm run test:postgres`、51件中51件pass。うちI3-01dの新規9件）

### `list.pg.mjs`（9件）

| 試験 | 確かめたこと |
|---|---|
| 一致 | 5つの主体・filter（agent、agentの`status=open`、employee、auditor、L1 service）で、cursorでたどった全ページが、`authorize`が許す行のID順（byte順）と同じ。batchedとper_rowのページが同じ。大文字のID（`T-900`）は小文字の前。可視ASCIIでないIDは返らない。org-bの主体は行を得ない（policyはorg-aの物）。L1の項目は`id`・`title`だけ |
| 文の数 | 10行と100行のページで、batchedは最初10・次11、per_rowは最初9・次10に3×行を足した数 |
| 共有store | 1つのpoolで発行したcursorを、別のpoolで続けられる。表の行はhandleを持たず、主キーはhandleのSHA-256。位置はページの最後のID |
| 拒否 | 未知のhandle。別の主体（`actor`）・filter（`filter`）は拒否し、記録は残り、持ち主は続けられる。別のtenantのセッションでは見つからない（`unknown`）。期限切れ（300 ms）は`expired`で消える。主体のepochが進めば`stale`で消える。tenantのpolicy epochが進んでも`stale`。主体のroleがなくなれば`plan`で消える |
| 大きさ | 上限3で5回発行すると3件で、最も古いものが消える。別の主体の記録は数えない。期限切れは、同じtenantの次の発行で消え、別のtenantの物は`sweepExpired`で消える |
| 途中の失効 | ページの行を読んだ直後（試験のpluginが結果を受けてから）に、主体のroleを消してcommitする。batchedもper_rowも、行の後のepochの確認で作り直し、新しいsnapshotではplanがないので空になる。古い判定の行は返らない |
| 途中の行の変更（PR #42のレビュー） | ページの行を読んだ直後に、最初のticketを閉じてcommitする（versionが進み、epochは進まない）。L1は閉じたticketを見られない。batchedはページの確認で気付いて作り直し、閉じたticketを除いた10件を返す。per_rowは、その行のloadで判定が拒否になり、ページを拒否する。古い内容は返らない |
| 途中の有効化（PR #42のレビュー） | ページの行を読んだ直後に、tenantのpolicy epochを進めてcommitする。batchedもper_rowも`policy_changed`で拒否し、行を返さない。同じ古いpolicyでの次の要求も、行を読む前に`policy_changed`。新しいepochで読み直したpolicyなら返る |
| index | 3万行の表で、主キーだけでは並べ替え（Sort）。一覧のindexを足しても、統計がなければ並べ替えのまま。統計を足すと、agentは`tickets_list`、employeeは`tickets_owner_list`をたどり、並べ替えがない |

既存の42件（I3-01aの8件、I3-01bの13件、I3-01cの21件）も同じ実行でpass。

## 7. 欠陥注入

1つずつ注入し、実PostgreSQLの試験（その時点の49件。PR #42のレビューで足した2件の前）を走らせた。13件すべてを検出した。

レビューの2つの修正は、それぞれ外して確かめた。

- 2つのpolicyの確認を外すと、途中の有効化の試験が失敗した（49件pass、1件fail）。
- batchedのページの確認を外すと、途中の行の変更の試験と文の数の試験が失敗した（49件pass、2件fail）。

| 注入 | 失敗した試験 |
|---|---|
| K1 表がhandleのdigestでなく、handleの一部を鍵にする | 2件（共有store、拒否） |
| K2 期限を見ない | 1件（拒否: `expired`にならない） |
| K3 別の主体の誤用で記録を消す | 1件（拒否: 持ち主が続けられない） |
| K4 主体ごとの上限がない | 1件（大きさ） |
| K5 発行の時にtenantの期限切れを消さない | 1件（大きさ） |
| K6 cursorの表にRLSがない | 1件（拒否: 別のtenantのセッションで`actor`になる） |
| K7 cursorのepochを比べない | 1件（拒否: `stale`にならない） |
| L1 行の後のepochの確認がない | 1件（途中の失効: 古い判定の行が返る） |
| L2 batchedの項目を判定のfieldに限らない | 1件（一致: L1の項目に`status`が出る） |
| L3 staleのページを作り直さない | 1件（途中の失効: 空でなく`unavailable`） |
| L4 cursorの位置をページの最初の行にする | 2件（一致、共有store） |
| I1 長さの確認に統計を置かない | 1件（index: 並べ替えのまま） |
| I2 一覧のindexを`COLLATE "C"`なしで宣言する | 1件（index: 並べ替えのまま） |

planの句と`authorize`が食い違った行を、ページを拒否せずに除く変更は注入していない。この試験の句と`authorize`は一致する（I3-01aの性質試験）ので、その食い違いを作れない。

## 8. 検証

| コマンド | 結果 |
|---|---|
| `pnpm run test:postgres` | 51件中51件pass（I3-01aの8件、I3-01bの13件、I3-01cの21件、I3-01dの9件）。所要は約14秒（コンテナの起動を除く） |
| `pnpm run bench:postgres -- --raw docs/measurements/I3-01d-list-bench-raw.json` | `ok (3 runs)`、failures 0（§5）。所要は約10分 |
| `pnpm test` | 500件中500件pass（`check:boundaries`を含む） |
| `pnpm run package:check` | ok。plan-kyselyのtarballは4ファイル・7,573 bytes（変わらず） |
| `pnpm audit` | 既知の脆弱性0件 |
| `docs/plan/v0.1/MANIFEST.sha256` | 29件すべて一致 |
| lockfile | 変更なし |

## 9. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | 既存業務ホストへの適用。ホストの表に、cursorの共有store、一覧のbatchedの1ページ、`COLLATE "C"`のindexと長さの確認の統計を置く。`checkMapping`の後、ホストは一覧の最初のページのquery planを確かめる | I3-02 |
| 2 | ADR-037（I3-01dの部分）の採否 | PO |

## 10. 安全上の残余リスク

- **統計に依る計画:** indexが使われるかは、plannerの見積もりに依る。統計がない、ANALYZEされていない、分布が大きく変わった、のどれでも、全行を読んで並べる計画に戻りうる（結果は同じで、遅くなるだけ）。ホストは、統計を置き、一覧の計画を確かめる（I3-02）。
- **主体ごとの上限:** 同じ主体の発行が並ぶと、並んだ数だけ上限を超えうる（次の発行で戻る）。上限は記録の数を抑える物で、安全の境界ではない。
- **期限切れの掃除:** 発行の時の掃除はそのtenantの一定数だけ。発行の少ないtenantの期限切れは`sweepExpired`まで残る（使えば`expired`で拒否され、消える）。表が持つのはhandleのdigestと束縛の項目だけ。
- **計測は1台:** 1台のmacOSのDocker（PostgreSQLはコンテナ、loopback）。往復の時間は環境で大きく変わる。per_rowの遅さは往復の数に比例するので、ネットワーク越しのDBでは差がさらに大きくなると考えられる（確かめていない）。
- **Projectは計測していない:** 既存ホストの認可のAND（ADR-045、I1-08c）を持つProjectの一覧は、この計測に含めていない。ホストの条件は`pageOf`の`host`でANDされる（I3-01aで一致を確認）が、その計画と時間は確かめていない。
- **ADR-037はproposed:** 採否はPOが決める。
