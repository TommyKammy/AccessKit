# I3-01b | 更新のTOCTOU・失効（PostgreSQLの行ロック）と、RLSの規則

- 実施日: 2026-12-07 JST
- ブランチ: `i3/01b-toctou-rls`（main `2f06079`の上）
- 位置付け: I3-01を3つのdeltaに分けた2つ目（PO決定、2026-12-07）。I3-01aは一覧のadapter、I3-01cはreceiptの一意性・有効化のCAS・outboxのlease・cursorの共有store・N+1。
- 受入: ADR-037の「I3-01の受入条件」のうち、失効の有効時点と更新のTOCTOU（ADR-016の追加条件）と、RLSを使う場合の規則。I03（更新と失効の競合）とI10（無関係な主体の変更）を実PostgreSQLで確かめる
- 置き場所（PO決定、2026-12-07）: RLSの起動時の確認（`checkRls`）とcontextの設定（`withAuthzContext`）は`@accesskit/plan-kysely`の製品API。更新transactionはホストの表に依存するので、試験側の参照実装（`packages/plan-kysely/test/pg-host.mjs`）にし、I3-02はその形に従う
- 関係: ADR-016（追加条件）、ADR-037、ADR-040、INV-02、INV-11、INV-13
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Kysely 0.29.9、pg 8.23.1（試験だけ）、PostgreSQL 17.12（公式イメージ、I3-01aと同じdigest）

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/plan-kysely/src/index.ts` | `withAuthzContext`・`checkRls`を追加（§3）。既存の関数は変えていない |
| `packages/plan-kysely/test/pg-host.mjs`（新規） | 更新transactionの参照実装と、その表・trigger・RLSのpolicy・アプリのロールの権限（§2） |
| `packages/plan-kysely/test/toctou.pg.mjs`（新規、8件） | 更新と失効の競合を、2つの接続で順序を作って確かめる（§4.1） |
| `packages/plan-kysely/test/rls.pg.mjs`（新規、5件） | `checkRls`の報告と、その回避が実際に起きること。`withAuthzContext`の期間。RLSとplanのAND（§4.2） |
| `packages/plan-kysely/test/pg-support.mjs`（新規） | 試験の接続（ファイルごとのDB、実行ごとの乱数のpasswordのロール、lock待ちの観測） |
| `packages/plan-kysely/test/plan-kysely.test.mjs` | 新しい2つの関数が、不正な入力をqueryの前に拒否すること（件数は5件のまま、assertを追加） |
| `test/consumer/app.mjs`・`test/consumer/plan-kysely.ts` | exportの一覧と型の検査に2つの関数を追加 |
| ADR | ADR-037（TOCTOU・RLSの部分）、ADR-016（PostgreSQLの方式）、README |

依存は増やしていない（lockfileの変更なし）。core・enforcement・参照ホストは変えていない。

## 2. 更新transaction（参照実装、`pg-host.mjs`）

### 2.1 方式: 行ロック

ADR-016はPostgreSQLに「行ロックまたは認可版のCAS」を求める。**行ロックを使う。**

- READ COMMITTEDでは、書込みどうしはSQLiteの`BEGIN IMMEDIATE`のようには直列化されない。
- versionのCASだけでは、失効との順序が決まらない。更新が再確認した後、COMMITの前に、失効がcommitできる。その場合、失効のcommitの後に、失効の前の状態で判定した更新がcommitされてしまう（ADR-016の「失効がcommitされた後の更新は必ず拒否」に反する）。
- そこで、更新transactionは、何かを読む前に、合成epochを持つ行をロックする: `select … from principals p, tenants t where … for share of p, t`。
- 失効は、主体のepoch（またはtenantのpolicy epoch）を同じtransactionで進める書込みである。主体・membership・roleのどの変更も、triggerが主体の行をUPDATEする。その行の書込みには、FOR SHAREと衝突するロックが要る。したがって、この主体・このtenantの失効は、DBが更新の前か後かに順序付ける。
  - 更新のロックの前にcommitされた失効、またはロックを求めた時に途中の失効: ロックはそのCOMMITを待つ。更新は新しいepochを読み、確定しない（`stale`）。
  - ロックの後に始まった失効: 更新のCOMMITを待つ。更新は失効の前の状態で判定されている。
- ロックの後の読取りは別の文にする。READ COMMITTEDでは文ごとに、それより前のcommitが見える。そのため、ロックが待った失効も、snapshotの読取りに入る。
- 他の主体の変更は、この行に触れない。待つことも待たれることもない（I10）。同じtenantの行へのFOR SHAREどうしは両立するので、同じtenantの他の更新も並んで進む。
- 分離レベルはREAD COMMITTEDを明示する。REPEATABLE READでは、ロックの待ちの後にserialization failureになる（§5 F6）。

### 2.2 transactionの中の順序（ADR-040 §3と同じ。receiptとoutboxはI3-01c）

1. 主体とtenantの行をFOR SHAREでロックし、別の文で主体のsnapshotを読む。合成epochが判定のepochと同じであること（違えば`stale`）。
2. ticketをtenantの中でFOR UPDATEで読む。versionが認可したversionであること（違えば`conflict`）。
3. ホストの認可を、そのsnapshotとその行でもう一度行う（awaitしてよい。ロックは保たれる）（違えば`denied`）。
4. 変更後の業務規則（違えば`invalid`）。
5. 書込み可能な列とversionだけをUPDATEし、WHEREに手順2のversionを入れる。
6. RETURNINGの行で、変えた列と1つ進んだversion以外が変わっていないこと。
- `lock_timeout`（既定2,000 ms、transactionの中だけ）でロックが取れない場合、またはPostgreSQLがdeadlockを解いた場合は`busy`（rollback、何も変わらない）。

### 2.3 DBの規則とアプリのロール

- triggerは、SQLiteの参照ホスト（ADR-032、ADR-040 §4）と同じ規則にする。epochは増えるだけ。主体の変更はそのepochを進める。membership・roleの追加・変更・削除は主体のepochを進める。ticketのversionはUPDATEごとに進む。鍵は変わらない。ticketは削除しない。
- ticketsはRLSを有効にし、FORCEする。policyはtenantの列をcontextの`accesskit.tenant_id`と比べる（USINGとWITH CHECK）。
- アプリのロールはNOSUPERUSER・NOBYPASSRLSで、表を所有しない。ticketsのUPDATEは`title`・`status`・`version`の列だけに許す（一般の更新の列の制限をDBの権限でも持つ。INV-13）。
- FOR SHAREには、ロックする表の列のどれかへのUPDATE権限が要る。アプリのロールには、epochの列のUPDATEだけを許す。triggerがepochを増やす方向にしか変えさせないので、この権限でできるのは失効を起こすことだけである。

## 3. 製品API（`@accesskit/plan-kysely`）

- **`withAuthzContext(db, context, fn)`:** `fn`をtransactionの中で走らせる。contextの各設定を`set_config(name, value, true)`（transactionの中だけ）で入れる。値はCOMMIT・ROLLBACKで消え、poolの同じ接続の次の利用に残らない。`db`がtransactionなら、そのtransactionに設定して`fn`を走らせる（分離レベルなどはホストが決める）。名前が`<prefix>.<name>`でない、値が空・孤立surrogate・NULを含む、`fn`が関数でない場合は、queryの前に`TypeError`。
- **`checkRls(db, tables, { schema })`:** 起動時に、要求を処理する接続で呼ぶ。RLSを飛ばせる経路を報告する。
  - `role_superuser`、`role_bypassrls`: どちらもすべてのpolicyを飛ばす。
  - `table_missing:<t>`、`rls_disabled:<t>`、`no_policy:<t>`。
  - `owner_bypasses:<t>`: ロールが表の所有者の権限を持つ（所有者そのもの、または所有者のロールを継承するメンバー）のに、FORCE ROW LEVEL SECURITYでない。
  - policyが何を比べるかはホストの物（catalogだけを読む）。不正な表名・schema名は、queryせずに`table_name`。

## 4. 試験（`pnpm run test:postgres`、21件中21件pass。うちI3-01bの13件）

### 4.1 更新と失効（`toctou.pg.mjs`、8件）

更新はアプリのロール（RLSの下）で走らせる。順序は2つの接続で作り、待ちは`pg_stat_activity`の`wait_event_type = 'Lock'`で観測する。

| 試験 | 確かめたこと |
|---|---|
| 判定の後にcommitされた失効（role削除、membershipの無効化、主体の無効化、tenantのpolicy epoch） | 4種とも`stale`。行は変わらない |
| 途中の失効（role削除、tenantのpolicy epoch） | 更新はロックで待つ。失効のCOMMITの後に新しいepochを読み、`stale`。行は変わらない |
| 途中の更新（認可の段階で止めた） | 失効（role削除、tenantのpolicy epoch）は更新のCOMMITまで待つ。更新は確定し、その後、前の判定での更新は`stale` |
| I10 | 更新を止めている間に、他の主体のrole変更と、同じtenantの他のticketの更新が完了する。止めていた更新も確定する（`stale`にならない） |
| 同じticketの2つの更新 | 2つ目は行で待ち、1つ目の確定の後に`conflict` |
| `busy` | 主体の行を別のtransactionが持つ間、`lock_timeout` 200 msで`busy`、行は変わらない。ロックが空いた後、同じ判定で確定する |
| `denied`・`invalid` | 再確認の拒否、変更後の規則の違反（未知のstatus、制御文字）。membershipのないtenantは`stale` |
| アプリのロールに対するDBの規則 | 書込みできない列（`owner_id`・`tenant_id`）は権限エラー、versionを進めない更新はtriggerが拒否、削除は権限エラー、epochを減らす更新はtriggerが拒否、主体の`active`は権限エラー。contextのない読取りは0行 |

### 4.2 RLS（`rls.pg.mjs`、5件）

| 試験 | 確かめたこと |
|---|---|
| `checkRls`の報告 | アプリのロールとFORCEされた表はok。RLSのない表、policyのない表、存在しない表、アプリのロールが所有する表、所有者のロールを継承するメンバー、superuser（BYPASSRLSなし）、BYPASSRLSのロール、別のschemaを、それぞれ報告する。コンテナのbootstrapのsuperuserはBYPASSRLSも持つので、2つとも報告する |
| 報告した回避が実際に起きる | contextなしで、BYPASSRLS・superuser・所有者・所有者のメンバーは全tenantの行を見る。アプリのロールは0行。FORCEを付けるとメンバーも0行になり、`checkRls`もokになる |
| `withAuthzContext`の期間 | 接続が1つのpoolで、context内は自tenantの行だけ。終了後は同じbackend（`pg_backend_pid`が同じ）で0行、設定は空。`fn`の例外ではrollbackし、contextも残らない。transactionに渡すと、そのtransactionに設定する |
| WITH CHECKと不正なcontext | context内で他tenantへのINSERT・UPDATEは拒否（42501）。不正な名前・空・孤立surrogate・NUL・文字列でない値は、`fn`を呼ばずに`TypeError` |
| RLSとplanのAND | 自tenantのcontextで、planの行は`authorize`が許す行と一致。RLSだけでは、`authorize`が拒否する行（他の所有者、restricted）も見える。他tenantのcontextでは、planがあっても0行 |

既存のI3-01aの8件（一致の性質試験など）も同じ実行でpass。所要は約5.5秒（コンテナの起動を除く）。

## 5. 欠陥注入

1つずつ注入し、実PostgreSQLの試験を走らせた。10件すべてを検出した。

| 注入 | 失敗した試験 |
|---|---|
| F1 epochの行をFOR SHAREでロックしない | 3件（途中の失効、途中の更新、busy） |
| F2 snapshotをロックの前に読む | 1件（途中の失効: 古いsnapshotで確定してしまう） |
| F3 epochを比べない | 3件 |
| F4 roleの変更が主体のepochを進めない | 3件 |
| F5 ticketをFOR UPDATEで読まない | 1件（2つの更新: 2つ目が待たずに先に確定する） |
| F6 REPEATABLE READにする | 2件（ロックの待ちの後にserialization failure） |
| F7 contextをsessionに設定する（`set_config(…, false)`） | 2件（次の利用に残る） |
| F8 所有者の判定でFORCEを見ない | 2件 |
| F9 所有者だけを見て、継承するメンバーを見ない | 1件 |
| F10 BYPASSRLSを見ない | 1件 |

最初の注入の実行では、F1で試験が失敗した後、閉じたままのgateと開いたままのtransactionが接続を返さず、ファイルの`after`が終わらなかった（300秒で打ち切り、そのコンテナは消した）。試験を、失敗してもgateを開き、transactionをrollbackする形（`finally`）に直してから、10件を走らせ直した。

## 6. 検証

| コマンド | 結果 |
|---|---|
| `pnpm run test:postgres` | 21件中21件pass（I3-01aの8件、I3-01bの13件） |
| `pnpm test` | 500件中500件pass |
| `node scripts/check-boundaries.mjs` | ok（9パッケージ） |
| `pnpm run package:check` | ok。plan-kyselyのtarballは4ファイル・7,573 bytes。consumerの型の検査ok |
| `pnpm audit` | 既知の脆弱性0件 |
| `docs/plan/v0.1/MANIFEST.sha256` | 一致 |

## 7. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | operation receiptの一意性と、監査outboxを、この更新transactionに入れる（ADR-041のPostgreSQL版）。outboxの取得とlease（`FOR UPDATE SKIP LOCKED`）、有効化のCAS、cursorの共有store、一覧のN+1、`COLLATE "C"`のindexと10万行の計測 | I3-01c |
| 2 | 既存業務ホストへの適用。ホストの表で、epochを持つ行のロック・triggerによるepochの更新・アプリのロールの権限・`checkRls`の起動時の呼出しを、この参照実装の形にする | I3-02 |
| 3 | ADR-037（TOCTOU・RLSの部分）の採否 | PO |

## 8. 安全上の残余リスク

- **ホストのtrigger:** 方式の前提は「失効が、epochを持つ行の書込みと同じtransactionである」こと。ホストが、epochを進めずにroleやmembershipを変える経路を持つと、更新はその変更を待たない（F4）。I3-02で、ホストのすべての変更経路を確かめる。
- **同じtenantの行のロック:** tenantのpolicy epochの更新（policyの有効化）は、そのtenantの途中の更新をすべて待つ。更新を待たせる時間は`lock_timeout`と認可の処理時間で決まる。外部呼出しを挟む操作は、ADR-016の重要操作の規則（外部呼出しの後にtransactionの中で再確認）に従う。
- **epochの列のUPDATE権限:** アプリのロールはepochを進められる（失効を起こすだけで、権限を広げない）。悪用されると、自分や他人の判定を`stale`にし続けられる（可用性）。
- **policyの中身:** `checkRls`は回避の経路を見るが、policyの式（`using (true)`など）が正しいかは見ない。ホストの試験の責任である。
- **単一の実行環境:** PostgreSQL 17.12の1台。他の版、`row_security`の設定の違い、接続のpooler（PgBouncerのtransaction mode等）での`set_config`の挙動は確かめていない。transaction modeのpoolerでも、`set_config(…, true)`はtransactionの中だけなので、設計上は漏れない。
- **ADR-037はproposed:** 採否はPOが決める。
