# I3-01c | receiptの一意性と監査outbox、outboxの複数workerの取得、PAPの有効化のCAS（PostgreSQL）

- 実施日: 2026-12-07 JST
- ブランチ: `i3/01c-receipts-outbox-pap`（main `b301d2c`の上）
- 位置付け: I3-01の3つ目のdelta。I3-01cの残り（cursorの共有store、一覧のN+1、`COLLATE "C"`のindexと10万行の計測）はI3-01dに分けた（PO決定、2026-12-07）
- 受入: ADR-041（receiptとoutbox）、ADR-043（outboxの配送）、ADR-042（PAP）の規則が、書込みをDB全体で直列化しないPostgreSQLでも成り立つこと。I06・I07・I08を実PostgreSQLで確かめる
- 置き場所（PO決定、2026-12-07）: 製品APIは増やさない。どれもホストの表に依存するので、I3-01bと同じく試験側の参照実装にする（`pg-host.mjs`の更新transaction、`pg-outbox.mjs`、`pg-pap.mjs`）。I3-02はその形に従う
- 関係: ADR-037、ADR-041、ADR-042、ADR-043、ADR-016、INV-11、INV-15、INV-18
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Kysely 0.29.9、pg 8.23.1（試験だけ）、PostgreSQL 17.12（公式イメージ、I3-01aと同じdigest）

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/plan-kysely/test/pg-host.mjs` | 表（`audit_outbox`、`operation_receipts`、`policy_revisions`、`pap_permissions`、tenantsの有効なrevision）とtrigger、アプリのロールとworkerのロールの権限。更新transactionにreceiptとeventを入れた（§2） |
| `packages/plan-kysely/test/pg-outbox.mjs`（新規） | outboxの取得・記録・1件の配送（§3） |
| `packages/plan-kysely/test/pg-pap.mjs`（新規） | 公開と有効化（§4） |
| `packages/plan-kysely/test/receipts.pg.mjs`（新規、7件） | §5.1 |
| `packages/plan-kysely/test/outbox.pg.mjs`（新規、8件） | §5.2 |
| `packages/plan-kysely/test/pap.pg.mjs`（新規、6件） | §5.3 |
| `packages/plan-kysely/test/toctou.pg.mjs` | `updateTicket`の新しい引数（operation・record、認可の結果は`{ allow, evidence }`）に合わせた。試験の内容は同じ |
| ADR | ADR-037（I3-01cの部分）、ADR-041・ADR-042・ADR-043（PostgreSQL版の読替え）、README |

製品パッケージ（`src/`）は変えていない。依存も増やしていない（lockfileの変更なし）。試験は`@accesskit/audit`（workspaceのroot）の`validateAuditEvent`を使う。

## 2. receiptとevent（更新transaction、`pg-host.mjs`）

SQLiteの参照ホストは、`BEGIN IMMEDIATE`でDB全体の書込みを直列化する。そのため、transactionの最初のreceiptの確認だけで、同じoperationの確定が1回になる（ADR-041 §2の2）。PostgreSQLのREAD COMMITTEDでは、2つの実行が、どちらもreceiptのない状態を見て進みうる。

- **同じticket:** receiptの確認を、ticketの`FOR UPDATE`の後に置く。後の実行は行で待ち、先の実行のCOMMITの後、別の文でreceiptを読み、receiptから答える。確認をロックの前に置くと、後の実行は新しいversionを読み、`conflict`になってしまう（§6 C1）。
- **別のticket（同じoperation IDで内容が違う）:** 確認どうしに順序がない。receiptの主キー(tenant, 主体, operationId)が最終の裁定になる。
  - 後のINSERTは先のtransactionを待つ。先がcommitすれば`unique_violation`、rollbackすれば後の実行が進む。
  - `unique_violation`ではtransactionの全体（業務の変更、event）がrollbackされ、commit済みのreceiptから答える（同じ内容は`duplicate`、違えば`operation_conflict`）。
- **transactionの中の順序:**
  1. 主体とtenantの行を`FOR SHARE`でロックする（I3-01b）。
  2. ticketを`FOR UPDATE`で読む。
  3. receiptを確認する（あれば答える）。その後で、クライアントの`expectedVersion`を認可したversionと比べる。
  4. snapshotとepoch（`stale`）、versionを確かめる（`conflict`）。
  5. 認可をもう一度行う。結果は`{ allow, evidence }`で、evidenceはeventに使う。
  6. 規則を確かめ、UPDATEし、変更後を確かめる。
  7. event（`audit_outbox`）、receiptの順にINSERTし、COMMITする。eventの形は参照ホストの`auditEventOf`と同じ（値を含めない）。
- **表の規則（SQLiteのホストと同じ）:**
  - receiptは一度だけ挿入し、変更も削除もしない（trigger）。
  - eventとそのscopeは変わらない。配送済み・dead letterのeventは最終の状態。attemptsは増えるだけ。削除はしない（trigger）。
  - アプリのロールは、eventとreceiptをINSERTできるだけ（UPDATE・DELETEの権限はない）。

## 3. outboxの取得（`pg-outbox.mjs`）

- **取得:** 1つの文。`update audit_outbox o set attempts = attempts + 1, lease_until = clock_timestamp() + <lease> where o.event_id = (select event_id from audit_outbox where <期限が来た> order by created_at, event_id limit 1 for update skip locked) returning …`
  - 副問合せが最も古い期限の来たeventをロックし、別のworkerが取得中のeventは飛ばす。
  - 文の終わりでcommitされる。以後はleaseがそのeventを「期限が来た」から外す。
  - 「期限が来た」はSQLiteのホストと同じ条件（未完了、次の試行の時刻が来た、leaseがない・切れた）。部分index `audit_outbox_pending`（未完了の行だけ）を同じ形で作った。
- **時刻:** DBの時計（`clock_timestamp()`）。workerの時計は使わない。
- **記録の条件:** SQLiteのホストと同じ。
  - 配送済みは、eventが未完了であることだけを条件にする（送ったので、どの取得からでも記録する）。
  - retry・dead letter・解放は、取得時のattemptsも条件にする。leaseが切れて別のworkerが取り直したら、古い取得は何も変えられない（`claim_lost`）。
- **送信の前:** 保存したeventを`validateAuditEvent`で検査し、行のevent IDとtenantと照合する。違えばdead letter（`stored_invalid`）にし、送らない。
- **workerのロール:** eventの読取りと、配送の状態の列（attempts、lease、配送時刻・参照、次の試行、最後のエラー、dead letter）のUPDATEだけ。eventのINSERT・変更・削除はできない。
- backoff・jitter・ループは、SQLiteのホスト（`audit.mjs`）の物を変えずに使える。この参照実装は、retryの遅延を呼出し側から受ける。

## 4. PAP（`pg-pap.mjs`）

意味はSQLiteのホスト（`pap.mjs`、ADR-042）と同じ。違うのは書込みの順序の付け方だけである。

- **有効化:**
  - tenantの行を`FOR NO KEY UPDATE`でロックしてから、期待するrevisionと比べる（CAS）。
  - UPDATEも同じ条件（`is not distinct from`）で守り、同じ文でtenant policy epochを1つ進める。tenantsのtriggerは、有効なrevisionを変えてepochを進めない更新を拒否する。
  - 更新は同じ行を`FOR SHARE`で持つ。そのため、有効化は途中の更新を待ち、その後の更新は新しいepochを読む（`stale`）。
  - `FOR NO KEY UPDATE`は、外部キーの確認の`FOR KEY SHARE`と衝突しない。tenantを参照するINSERT（receipt、event、revision）は、有効化を待たない。
- **公開:**
  - 同じpolicyの公開者を、transactionの間だけのadvisory lockで直列化する。鍵はtenantとpolicy IDのhash（`hashtextextended`）。hashの衝突は、2つのpolicyの公開者を余分に直列化するだけである。
  - ロックの後、別の文で既存の最大のrevisionを読み、それ以下なら`conflict`。
  - ロックがないと、READ COMMITTEDでは未commitの行が互いに見えない。revision 2と3の公開が並ぶと、3の後に2がcommitされうる。
  - advisory lockはtenantの行に触れない。公開は更新を待たず、更新も公開を待たない（公開は判定を変えない）。
  - revisionは一度だけ挿入し、既存のどれよりも大きいこと、変更も削除もしないことを、triggerでも確かめる。
- **権限:** 主体の行とPAPの権限の行を`FOR SHARE`でロックしてから、主体（有効、membershipが有効）と権限を読む。
  - 権限の行の削除、または主体のepochの前進（membershipの変更を含む）が途中なら、操作はそのCOMMITを待ち、`denied`になる。
  - FOR SHAREに要るUPDATE権限は、権限の行の列に与える。triggerはその行のUPDATEをすべて拒否する。
- **receipt:** 更新と同じく、ロックの後に確認し、主キーを最終の裁定にする。eventとreceiptは変更と同じtransactionで書く。eventには文書を含めない。

## 5. 試験（`pnpm run test:postgres`、42件中42件pass。うちI3-01cの新規21件）

### 5.1 receiptとevent（`receipts.pg.mjs`、7件）

| 試験 | 確かめたこと |
|---|---|
| INV-15 | 確定した更新に、eventとreceiptが1つずつある。receiptはevent IDと確定後のversionを持つ。eventは`validateAuditEvent`を通り、scope・主体・operationが判定と一致する |
| I07 | 同じ内容の再送は、古いversionの判定のままでも`duplicate`（receiptは最初の物と同じ）。違う内容は`operation_conflict`。どちらも行を変えず、eventもreceiptも増えない。別の主体の同じoperation IDは、別のoperationとして確定する |
| eventが書けない | 既存のevent IDで更新すると、eventのINSERTが失敗し、ticketのUPDATEも含めて全体がrollbackされる。receiptもない |
| I06 同じticket | 1つ目を認可の段階で止める。2つ目はticketの行で待ち（`pg_stat_activity`で観測）、1つ目の確定の後に`duplicate`（receiptは同じ）。versionは1つだけ進み、eventは1つ |
| I06 確認の後の競合 | 1つ目（ticket A）をreceiptの確認の後で止め、2つ目（同じoperation ID、ticket B）を確定させる。1つ目は主キーで失敗し、全体がrollbackされ、2つ目のreceiptから答える。同じ内容なら`duplicate`、違えば`operation_conflict`。ticket Aは変わらない。receiptは1つ、eventは2つ目の物だけ |
| I06 未commitの鍵 | 別のtransactionが同じ鍵のreceiptを未commitで持つ間、実行は主キーで待つ。そのtransactionがcommitすれば`operation_conflict`、rollbackすれば実行が確定する |
| DBの規則 | アプリのロールはreceiptとeventを変更・削除できない（権限エラー）。所有者でも、receiptの変更・削除はtriggerが拒否する |

### 5.2 outbox（`outbox.pg.mjs`、8件）

| 試験 | 確かめたこと |
|---|---|
| 複数workerの同時取得 | 40件のeventを、8つの接続のworkerが同時に取得し尽くす。全体はちょうど40件で、重複がない。どれもattemptsは1。2つ以上のworkerが取得した |
| SKIP LOCKED | 最も古いeventを別のtransactionがロックしている間、取得は待たずに次のeventを返す。ロックが外れた後、最も古いeventを取得する |
| lease | lease（500 ms）の間は他のworkerが取得できない。leaseはDBの時計で未来にある。切れた後は取り直され、attemptsは2。古い取得のretry・dead letter・解放は何も変えない（`false`）。配送済みはどの取得からでも記録され、以後は最終（後の記録はどれも`false`） |
| 解放 | 取消しで解放したeventは、すぐに取得でき、attemptsは2 |
| `deliverOnce` | 検査済みのeventがsinkに渡り、配送済みと参照が記録される。retryは次の試行の時刻まで取得されず、最後の試行でdead letter（最後のエラーは理由）。sinkの例外は`sink_error`。行のtenantとeventのscopeが違うeventは送らず、dead letter（`stored_invalid`） |
| 実際のRetraced sink（PR #41レビュー） | `createRetracedSink`（fetchは注入した合成の応答）をportの呼び方`deliver(event, { signal })`で呼ぶ。fetchにAbortSignalが渡る。201のreceiptのidが`delivered_ref`に入る。413は1回目でdead letter（`too_large`）。503とRetry-After 120秒は、指定の遅延（100 ms）より長く待つ |
| portの形でない応答・期限・取消し（PR #41レビュー） | `undefined`・`null`・`{}`・未知のstatus・未知の理由は、最大試行の前ならretry（`sink_error`）で、dead letterにならない。signalを無視するsinkは期限（200 ms）で`timeout`のretry。取消しは取得を解放し（`released`）、eventはすぐ取得できる |
| DBの規則 | workerのロールは、eventのINSERT・変更・tenantの変更・削除ができない（権限エラー）。attemptsは増やせるが、減らすとtriggerが拒否する。所有者でも、eventの変更・削除、配送済みのeventの変更はtriggerが拒否する |

### 5.3 PAP（`pap.pg.mjs`、6件）

| 試験 | 確かめたこと |
|---|---|
| I08 | 公開と有効化が、eventとreceiptと一緒に確定する。同じrevisionの公開は`conflict`、権限のない主体は`denied`。有効化はepochを1つ進め、eventは`validateAuditEvent`を通り、policyの参照・新しいepoch・権限を持つ。古い期待、違うdigest、ないrevision、違うcatalog、権限のない主体は確定せず、有効なrevisionもepochも変わらない。前のrevisionの有効化（rollback）も確定する |
| I06 PAPの再送 | 同じ内容の再送は`duplicate`、違う内容は`operation_conflict`。revisionは1つだけ |
| I08 同時の有効化 | tenantの行を別のtransactionが持つ間に、同じrevisionを期待する3つの有効化を始める。3つとも行で待つ。行が空くと、1つが確定し、2つが`conflict`。epochは1つだけ進む |
| I03 更新と有効化 | 更新を認可の段階で止める（tenantの行は`FOR SHARE`）。`lock_timeout` 200 msの有効化は`busy`で、何も変わらない。待つ有効化は行で待ち、更新の確定の後に確定する。有効化の前の判定での更新は`stale` |
| I08 公開の順序 | 同じpolicyの公開者のadvisory lockを別のtransactionが持つ間に、revision 3、2の順に公開を始める。どちらもロックで待つ。ロックが空くと、3が確定し、2は`conflict`。revisionは1と3だけ。更新を認可の段階で止めている間に、公開が確定し、止めていた更新も確定する |
| 権限の失効 | 権限の行の削除が未commitの間、有効化は待つ。削除のCOMMITの後に`denied`。有効なrevisionは変わらない |

既存の21件（I3-01aの8件、I3-01bの13件）も同じ実行でpass。

## 6. 欠陥注入

1つずつ注入し、実PostgreSQLの試験（その時点の40件。PR #41レビューで足した2件の前）を走らせた。15件すべてを検出した。1回の実行は300秒で打ち切り、打ち切った場合はコンテナを消した。

| 注入 | 失敗した試験 |
|---|---|
| C1 receiptをticketのロックの前に確認する | 1件（同じticketの2つの実行: 後の実行が`conflict`になる） |
| C2 `unique_violation`をreceiptから答えない | 2件（確認の後の競合、未commitの鍵） |
| C3 eventをtransactionの外（poolの別の接続）で書く | 打ち切り。接続1つのpoolでは、transactionが自分の接続の空きを待ち続ける。打ち切りまでに失敗と報告された試験は2件（PAPの更新を含む試験）。接続が複数あるpoolでは、敗れた実行のeventが残り、確認の後の競合の試験がそれを見るはずだが、その形では走らせていない |
| C4 receiptの主キーがない | 2件（確認の後の競合: 2回確定する。未commitの鍵: 待たない） |
| C5 内容によらず`duplicate`と答える | 4件 |
| O1 取得にSKIP LOCKEDがない | 1件（ロックされたeventで待つ） |
| O2 leaseを「期限が来た」に入れない | 打ち切り（同時取得の試験: 同じeventを取得し続け、終わらない） |
| O3 retryの記録を取得のattemptsで守らない | 1件（leaseの試験: 古い取得がretryを記録できる） |
| O4 配送済みのeventを最終にしない（trigger） | 1件 |
| O5 保存したeventのtenantを照合しない | 1件（scopeの違うeventを送る） |
| P1 有効化でtenantの行をロックしない | 1件（同時の有効化: 守られたUPDATEが0行になり、例外になる） |
| P2 tenantの行のロックもCASの条件もない | 1件（同時の有効化: 複数が確定し、epochが複数進む） |
| P3 公開でadvisory lockを取らない | 1件（公開者が待たない） |
| P4 権限の行をロックしない | 1件（失効を待たずに有効化が確定する） |
| P5 有効化でepochを進めない | 4件（triggerが拒否する） |

既存の注入（I3-01bのF1〜F10）は、この変更で触れていない経路なので、走らせ直していない。

## 7. 検証

| コマンド | 結果 |
|---|---|
| `pnpm run test:postgres` | 42件中42件pass（I3-01aの8件、I3-01bの13件、I3-01cの21件）。所要は約11秒（コンテナの起動を除く） |
| `pnpm test` | 500件中500件pass（`check:boundaries`を含む） |
| `pnpm run package:check` | ok。plan-kyselyのtarballは4ファイル・7,573 bytes（変わらず）。consumerの型の検査ok |
| `pnpm audit` | 既知の脆弱性0件 |
| `docs/plan/v0.1/MANIFEST.sha256` | 29件すべて一致 |
| lockfile | 変更なし |

## 8. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | cursorの共有store、一覧のN+1、`COLLATE "C"`のindexと10万行の計測 | I3-01d |
| 2 | 既存業務ホストへの適用。ホストの表で、receiptの確認の位置と主キーの裁定、outboxの取得、有効化と公開のロックを、この参照実装の形にする | I3-02 |
| 3 | ADR-037（receipt・outbox・PAPの部分）の採否 | PO |

## 9. 安全上の残余リスク

- **有効化の待ち:** 有効化は、そのtenantの途中の更新をすべて待つ。PostgreSQLの行ロックでは、既に持たれているFOR SHAREと両立する新しいFOR SHAREは、待っている有効化を追い越して取れると考えられる（この試験では確かめていない）。そうであれば、更新が絶えず続くtenantでは、有効化が`lock_timeout`まで待って`busy`になりうる。運用では、有効化の再試行と、待ちの時間の計測が要る（I3-01dの計測の対象にはしていない）。
- **advisory lockの鍵:** 公開の直列化は、すべての公開者が同じ鍵（tenantとpolicy IDのhash）を使うことに依る。この参照実装の外からrevisionをINSERTする経路は、triggerが「既存の最大より大きい」を確かめるが、未commitの行どうしの順序は守れない。I3-02で、ホストのすべての公開の経路を確かめる。
- **leaseの長さ:** leaseは送信の時間より長くする（SQLiteのホストは`leaseMs > deliveryTimeoutMs`を強制）。短いと、送信中に取り直され、同じevent IDで2回送られる（受け手がevent IDで重複を除く前提、ADR-043）。
- **receiptの主キーの待ち:** 同じoperation IDが別のticketに並ぶと、後の実行は先のtransactionの終わりまで主キーで待つ（`lock_timeout`の対象。超えれば`busy`で、何も変わらない）。
- **時刻:** receiptの確定時刻とoutboxの作成時刻はDBの時計（`clock_timestamp()`）。eventの`occurredAt`はホストの時計（SQLiteのホストと同じ）。2つはずれうる。
- **単一の実行環境:** PostgreSQL 17.12の1台。レプリカ、接続のpooler、他の版での挙動は確かめていない。
- **ADR-037はproposed:** 採否はPOが決める。
