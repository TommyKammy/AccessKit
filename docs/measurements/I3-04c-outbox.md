# I3-04c | 監査outboxの配送を製品APIに上げる（`@accesskit/audit-kysely`）

- 実施日: 2026-12-16 JST
- ブランチ: `i3/04c-outbox`（main `6ed6813`の上）
- 位置付け: 改善計画 段階3。ADR-057（accepted、2026-12-16）。ADR-055のP3
- 受入（ADR-057 §5）:
  - `outbox.pg.mjs`の8件が、製品APIの上で同じに通る。
  - DBなしの単体試験を足す（文の形、名前と引数の検査、sinkの答えの読み方、期限との競争）。
  - 欠陥注入の一覧を新しく作り、I3-01c §6のoutboxの性質（O1〜O5）を含め、すべて検出されることを確かめる。
  - `package:check`で、neutral platformで束ねられること、束に入るmodule、consumerの型検査を確かめる。
- 関係: ADR-057、ADR-055、ADR-041、ADR-043、ADR-010、ADR-002、INV-14、INV-15
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Kysely 0.29.9、pg 8.23.1（試験だけ）、PostgreSQL 17.12（使い捨てのdocker container、digest固定）

## 1. 変更範囲

| ファイル | 内容 |
|---|---|
| `packages/audit-kysely/`（新規） | `@accesskit/audit-kysely`（0.0.0、private）。peerは`kysely`と`@accesskit/audit`。`src/index.ts`、DBなしの試験`test/outbox.test.mjs` |
| `packages/plan-kysely/test/pg-outbox.mjs` | 削除（製品APIに移した） |
| `packages/plan-kysely/test/pg-host.mjs` | outboxの表・index・trigger・権限を、製品の文（`outboxTableStatements`・`outboxGrantStatements`）で作る。更新のtransactionは`enqueueAuditEvent`でeventを書く。返答に使うroleのoutboxの権限はINSERTだけ |
| `packages/plan-kysely/test/pg-pap.mjs` | PAPのeventも`enqueueAuditEvent`で書く |
| `packages/plan-kysely/test/outbox.pg.mjs` | 製品APIをimportする。取得の結果の名前（`eventId`・`attempts`）だけを直した。I3-04cの3件を足した |
| `toctou.pg.mjs`・`shadow.pg.mjs`・`interleave.pg.mjs`・`compare.pg.mjs`・`bench/shadow.mjs` | 試験のpolicyのdigestを、監査eventの形（`sha256:`と16進64文字）の合成値にした（§3.3） |
| `scripts/check-boundaries.mjs` | pure packageにtimerを禁じる規則を足した。`deadlineIn`で名前を挙げたファイルだけ、`AbortSignal.timeout`を許す（ADR-057 §4 案A）。`audit-kysely`を登録した |
| `scripts/package-check.mjs`、`test/consumer/` | tarball・束・consumer（実行と型）に`audit-kysely`を足した |
| `scripts/faults/I3-04c.mjs`（新規）、`test/scripts/fault-injection.test.mjs` | 欠陥注入の一覧（§4）。一覧の一覧に`I3-04c`を足した |
| `test/scripts/check-boundaries.test.mjs` | timerの規則と`deadlineIn`の試験 |
| `tsconfig.json`、`package.json`、`pnpm-lock.yaml` | workspaceへの登録だけ。外部の依存は増えていない |

## 2. 製品API（`@accesskit/audit-kysely`）

| 関数 | 意味 |
|---|---|
| `outboxTableStatements({ table, tenantsTable })` | 表、未完了の行の部分index、表の規則（行のtriggerと、truncateの文のtrigger）を作る文 |
| `outboxGrantStatements({ table, writer, worker })` | 書く側のroleはINSERTだけ。配送のroleはSELECTと配送の状態の列のUPDATEだけ |
| `checkOutboxTable(db, { table, schema })` | 起動時の検査。列と型、2つのtriggerがあって有効なこと、接続がsuperuser・表の所有者でなく、DELETE・TRUNCATE・eventの列のUPDATEの権限を持たないこと |
| `enqueueAuditEvent(t, event, { table })` | ホストのtransactionの中で、検査したeventを1文で挿入する（INV-15） |
| `claimNext`、`markDelivered`、`markRetry`、`markDead`、`release` | I3-01cの参照実装と同じ文と意味 |
| `deliverOnce(db, { sink, leaseMs, maxAttempts, delayMs, deliveryTimeoutMs, signal, table })` | 1件を取得し、送り、印を付ける。結果もI3-01cと同じ |

参照実装（I3-01c）から変えたこと:

- **表の名前:** 引数で受け取り、検査して引用する（既定は`audit_outbox`。最長51文字: `_no_truncate`を足して63 byte）。
- **取得の結果:** `{ eventId, tenantId, attempts, event }`（凍結）。参照実装は行そのもの（`event_id`など）を返していた。
- **引数の検査:** 名前、event ID、試行回数、待ち時間、理由のコード、receiptの参照を、問い合わせる前に検査する（`TypeError`）。
- **書込み（新）:** `enqueueAuditEvent`。
  - transactionでない接続を拒否する（INV-15）。
  - eventを`validateAuditEvent`で検査し、検査した写し（閉じた形のキーだけ）を書く。拒否の文言は、壊れたキーの場所だけで、値を含めない（INV-14）。
  - 文はINSERTだけで、RETURNINGを使わない（書く側のroleはSELECTを持たない）。
- **表の規則:**
  - `last_error`を理由のコード（`^[a-z_]{1,32}$`）に限るCHECKを足した（INV-14。SQLiteのホストと同じ）。印の関数も同じ形を検査する。
  - truncateを拒否する文のtriggerを足した。行のtriggerは、truncateでは動かない。
- **送信の期限（ADR-057 §4 案A）:** パッケージが`AbortSignal.timeout`で作る。`leaseMs`が`deliveryTimeoutMs`より長くなければ拒否する（SQLiteのホストと同じ）。
  - `check:boundaries`に、timer（`setTimeout`・`setInterval`・`setImmediate`・`AbortSignal.timeout`の呼出し）を禁じる規則を足した。既存のpackageに該当はない。
  - `audit-kysely`の`src/index.ts`だけ、`AbortSignal.timeout`を許す。他のtimerは、このファイルでも拒否する。
- **ホストに残したもの:** やり直しの間隔（backoffとjitter。`delayMs`で渡す）、配送のloopとmetrics、receipt、sinkの選択。sinkの答えの正規化は、パッケージの中に置いた（`@accesskit/audit`にまとめるかは、ADR-057のPOの決定4で後に決める）。

## 3. 試験

### 3.1 DBなし（`packages/audit-kysely/test/outbox.test.mjs`、13件）

Kyselyの`DummyDriver`を継いだ、決めた答えを返すdriverで、送った文と引数を確かめる。

- 表・権限の文の形、名前の検査と引用、最長の名前。
- 書込み: 1文のINSERT、検査した写し、余分なキー・tenantの形の誤り・transactionでない接続の拒否（文を送らない）。
- 取得の文（`for update skip locked`、DBの時計）、印の文の条件（配送済みは未完了だけ、他は取得の試行回数も）、引数の検査。
- 配送1回分: 配送済み（receiptの参照、形の違う参照は記録しない）、既に最終、期限の来たeventなし、文字列で返るjsonb、やり直し（ホストの待ち時間とRetry-Afterの長い方、上限）、最後の試行のdead letter、rejected、取得を失った印、portの形にない答えと例外（`sink_error`のやり直し）、行と合わない保存したevent（送らずに`stored_invalid`）、期限（signalを無視するsinkが`timeout`、sinkに渡すsignalの理由は`TimeoutError`）、取消し（`released`）、選択肢の検査（leaseと期限の関係を含む）。
- 起動時の検査: 名前の誤り（問い合わせない）、列の欠けと型、権限、triggerの欠けと無効。

### 3.2 実PostgreSQL（`outbox.pg.mjs`、11件）

- I3-01cの8件が、製品APIの上で同じに通る（取得の結果の名前だけを直した）。
- I3-04cの3件:
  - 起動時の検査: 配送のroleと返答のroleで`ok`。表の所有者（superuser）では5つの問題。triggerの無効・欠け、DELETEとeventの列のUPDATEの権限を、それぞれ名前で返す。
  - 書込み: ホストのtransactionの中で書き、transactionと一緒にrollbackされる。eventでない値とtransactionでない接続は、文を送らずに拒否する（BEGINとROLLBACKだけ）。同じevent IDは主キーで失敗する。書く側のroleは、eventを読めず、変えられず、消せず、truncateできない。
  - 表の規則: `last_error`に理由のコード以外を書けない（所有者でも`23514`）。所有者でもtruncateできない。leaseが期限より短い配送は、取得の前に拒否する。

### 3.3 試験の作り直しで見つかったこと

- **参照の更新が書いていたeventは、配送で必ずdead letterになる形だった。**
  - toctou・shadowなどの試験は、policyのdigestに`sha256:test-policy`という合成値を使っていた。監査eventの形（ADR-043）は`sha256:`と16進64文字である。
  - 参照の更新（`updateTicket`）はeventを検査せずに書いていた。これらの試験のeventは、配送のときに`stored_invalid`でdead letterになる。配送は試験していなかったので、気付かなかった。
  - `enqueueAuditEvent`が書く前に拒否し、6件の試験が失敗して分かった。試験のdigestを、正しい形の合成値（`sha256:`と`a`の64文字など）にした。
- **receiptからの外部キー:** 返答のroleのoutboxの権限をINSERTだけにしても、`operation_receipts`と`policy_revisions`からの外部キーの確認は通った（receipts・PAPの試験がpass）。PostgreSQLは参照先の表の所有者の権限で確認する。ADR-057 §6で「I3-04cで確かめる」とした点である。

## 4. 欠陥注入

`scripts/faults/I3-04c.mjs`。stageは、build → `outbox.test` → `outbox.pg` → `receipts.pg`。終了後に`after`で束ね直す。

`node scripts/fault-injection.mjs I3-04c --allow-dirty`（commit前の作業ツリー）: baselineがpassし、**27件中27件を検出**した（同値0、見逃し0）。I3-01c §6のoutboxの5件（O1〜O5）と、transactionの外の書込み（C3に当たる）を含む。

| 欠陥 | 検出したstage |
|---|---|
| 取得にSKIP LOCKEDがない（I3-01c O1） | outbox.test |
| leaseを「期限が来た」に入れない（O2） | outbox.test |
| retryの印を取得のattemptsで守らない（O3） | outbox.test |
| dead letterの印を取得のattemptsで守らない | outbox.test |
| 返却を取得のattemptsで守らない | outbox.test |
| 配送済み・dead letterのeventを最終にしない（trigger、O4） | outbox.pg |
| eventとscopeの変更を拒否しない（trigger） | outbox.pg |
| 試行回数が減るのを拒否しない（trigger） | outbox.pg |
| 削除を拒否しない（trigger） | outbox.test |
| truncateのtriggerを作らない | outbox.test |
| last_errorを理由のコードに限らない（表のCHECK、INV-14） | outbox.test |
| 印の理由をコードか確かめない（INV-14） | outbox.test |
| 保存したeventのtenantを行と照合しない（O5） | outbox.test |
| 保存したeventのIDを行と照合しない | outbox.test |
| 書く前にeventを検査しない | outbox.test |
| transactionの外でも書く（INV-15、I3-01c C3） | outbox.test |
| 送信に期限を付けない | outbox.test |
| leaseが期限より長いか確かめない | outbox.test |
| portの形にない答えをdead letterにする | outbox.test |
| Retry-Afterを使わない | outbox.test |
| 取消しで取得を返さない | outbox.test |
| 配送の印を未完了のeventに限らない | outbox.test |
| 書く側のroleにSELECTも与える | outbox.test |
| 配送のroleに表全体のUPDATEを与える | outbox.test |
| 起動時の検査でtriggerが有効か確かめない | outbox.test |
| 起動時の検査で表の所有者を拒否しない | outbox.test |
| 起動時の検査でeventの列のUPDATE権限を確かめない | outbox.test |

- 最初の2回の実行は、「送信に期限を付けない」で止まった（exit 2）。
  - 期限がないと、signalを無視するsinkへの送信が終わらない。単体試験は失敗せずに止まり続けた（1回目は900秒の打切り）。
  - 試験に時間の上限（node:testの`timeout`）を付けると、node:testはその試験を失敗ではなく取消し（cancelled）と数えた。runnerは失敗だけを検出と数えるので、2回目も止まった。
  - 試験の中で、2秒で答えがなければassertionで失敗させるようにした。手でこの欠陥を入れて、失敗（`fail 1`）になることを確かめてから、一覧全体を走らせ直した。
- 既存の一覧（I3-03a・I3-02aなど）のstageの試験のうち、policyのdigestを直したもの（§3.3）がある。それらの一覧の注入先（`pg-host.mjs`の4件）の文字列がそのまま見つかることは確かめた。一覧そのものは走らせ直していない。実PostgreSQLの全試験（87件）はpassしている。

## 5. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、`check:generated`、`check:boundaries`、DBなしの全試験） | 544件中544件pass（530件に、`outbox.test.mjs`の13件と、`check-boundaries`のtimerの規則の1件を足した） |
| `pnpm run test:postgres`（実PostgreSQL 17.12） | 87件中87件pass（84件に、`outbox.pg.mjs`のI3-04cの3件を足した） |
| 欠陥注入 I3-04c（`--allow-dirty`） | 27件中27件を検出。baselineがpassし、終了後に`after`で束ね直した |
| `pnpm run bench:shadow` | exit 0（3回、失敗0）。試験のdigestを直したので走らせた。値は記録しない |
| `pnpm run package:check` | exit 0。`@accesskit/audit-kysely`のtarballは4ファイル、8,963 B。束（gzip）: 14,447 B（103 module。`@accesskit/audit`のport、Kyselyを含み、Retracedのadapterを含まない）。consumerで公開API、peerが1つのinstanceに解決されること、型検査を確認 |
| `pnpm audit` | 既知の脆弱性なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1/`） | 29件中29件OK |
| `pnpm-lock.yaml` | workspaceの登録だけ（`@accesskit/audit-kysely`のlink。外部の依存は増えていない） |
| 試験の後のcontainer（`org.accesskit.owner`のlabel） | 0件 |

`bench/*.mjs`のうち、`bench:shadow`以外は走らせていない。

## 6. 引継ぎ

- **sinkの答えの正規化:** パッケージの中と、SQLiteの参照ホスト（`examples/reference-host/src/audit.mjs`）に、少しずつ違う形で2つある（Retry-Afterがないときの待ち時間の既定など）。`@accesskit/audit`にまとめるかは、ADR-057のPOの決定4で後に決める。
- **SQLiteの参照ホスト:** 変えていない。
- **receiptと観測の集計:** ADR-057 §1のとおり、見直しの時まで試験側に残す。

## 7. 安全上の残余リスク

- **PostgreSQLは1つの版:** PostgreSQL 17.12の1つのinstanceだけで確かめた。
- **leaseの余裕:** パッケージは`leaseMs > deliveryTimeoutMs`を強制するが、送信の後の印の時間は数えない。印の前にleaseが切れると、別のworkerが同じeventを送り直す。受け手がevent IDで重複を除く（ADR-043）ので安全は崩れないが、leaseには期限より十分な余裕を持たせる必要がある。
- **表の規則と所有者:** triggerは表の所有者なら無効にできる。`checkOutboxTable`は起動時に有効かを確かめるだけで、その後の変更は見ない。
- **時計:** receiptとoutboxの時刻はDBの時計、eventの`occurredAt`はホストの時計である（I3-01c §9のまま）。
- **timerの例外:** pure packageの規則に、`AbortSignal.timeout`の例外を1つ足した。期限はパッケージが作るので、ホストの時計の差し替え（試験の偽の時計など）は届かない。
