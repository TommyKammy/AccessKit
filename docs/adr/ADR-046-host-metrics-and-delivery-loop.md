# ADR-046 | 参照ホストの運用指標、outbox配送のloop、dead letterとdeny・readの監査の扱い

- Status: accepted（DOC-02、2026-12-16 PO決定）。起案: I1-08d、2026-12-06
- Date: 2026-12-06
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: 04 §4（運用指標）、05 §3（read/denyの記録要件はホストのpolicy、dead letter + 運用通知）、ADR-018（運用指標port）、ADR-030（runの指標）、ADR-041（receiptとoutbox）、ADR-043（配送）、ADR-045（`shadow_diff`）、12 INV-14

## Context

enforcementのrunは、contracts/11 §3のMetricsPortに判定の件数を出す（ADR-018・ADR-030）。ポートの名前は契約が固定している。

一方、ホストがrunの外で決める結果は、ログだけだった。I1-01〜I1-08cの引継ぎで、次を「I1-08（Gate）までに」指標にするとした。

- tenantにpolicyがない（`no_policy`）、ホストのエラー（`host_error`）。
- 一覧の`unsupported`（filterが見えない、既存ホストの条件がない）・`page_refused`・`cursor_refused`（理由ごと）。
- 更新のtransactionの結果（`stale`・`busy`・`conflict`・`commit_unknown`）、`duplicate`・`operation_conflict`・`replayed`。
- 保存したpolicyをload時に拒否した（`policy_refused`）。
- `shadow_diff`の件数（型・action・向きごと）。
- outboxの配送の結果、遅れ、dead letter。

また、outboxの配送は`runOnce`だけで、間隔と停止の組込みがなかった（I1-07 #4）。dead letterの再投入（I1-07 #3）と、deny・readの監査event（I1-05 #2、I1-07 #6）は、要否を判断するとした。

## Decision（提案）

### 1. ホストの指標port（`hostMetrics`）

contracts/11 §3のMetricsPortとは別の、ホストの任意のport。

- `increment(name, labels)`（必須）、`gauge(name, value, labels)`（任意）。
- `createHost`・`openPolicySource`・`openOutboxDelivery`・`startDeliveryLoop`が受ける。渡さなければ何もしない。

**名前:**

| 名前 | 種類 | ラベル | 何を数えるか |
|---|---|---|---|
| `host_request` | counter | `route`（routeの型）・`result`・`reason`（あれば） | ホストがログに出す要求の結果1件ごと |
| `shadow_diff` | counter | `resourceType`・`action`・`direction`（`accesskit_only`・`host_only`）・`host`（`allow`・`deny`・`error`） | 判定の差異1件ごと（ADR-045 §3） |
| `policy_refused` | counter | `reason` | 有効な保存revisionを使わなかったとき |
| `audit_delivery` | counter | `result`・`reason`（あれば） | outboxの取得1件の決着ごと（delivered・retry・dead_letter・released・claim_lost・settle_failed） |
| `audit_delivery_loop` | counter | `result`（`run_error`） | 配送の1回の実行が例外で終わったとき |
| `audit_outbox_pending` | gauge | なし | 配送済みでもdead letterでもないevent |
| `audit_outbox_dead` | gauge | なし | dead letterのevent |
| `audit_outbox_oldest_pending_ms` | gauge | なし | 最も古い未完了のeventの経過時間（なければ0） |

**ログから数える:** 指標は、ホストのログの項目から1か所（`metricOf`）で作る。ログに出す結果はすべて、同じコードで数えられる。ログと指標がずれない。

**ラベルは固定のコードだけ（ADR-018、INV-14）:**

- correlation ID、tenant・主体・resource・eventのID、値、エラーの文言は入れない。
- 短いコードでない値は`other`として送る。routeは`GET /v1/<path>/:id`の形か`audit_outbox`だけを通す。`reason`は、compilerの拒否の`<reasonCode>/<stage>`（例: `INVALID_POLICY/schema`）も通す（PR #29のレビュー）。
- tenantは、ADR-018の既定どおりラベルにしない。

**portの失敗は応答を変えない:** 例外とrejectされるpromiseは握りつぶし、ログに`metrics_error`（指標の名前だけ）を出す。

### 2. outbox配送のloop（`startDeliveryLoop`）

- 1回ずつ実行する（重ならない）。
  - batchを満たした実行の後は、すぐに次を実行する。
  - それ以外（dueなし、DBがbusy、例外）は、`intervalMs`の後に実行する。
- 各実行の後に、backlogのgaugeを設定する。backlogは部分indexだけで読む（`audit_outbox_pending`と新しい`audit_outbox_dead`）。配送済みの履歴は読まない。
  - portに`gauge`がなければ、backlogを読まない。続けて実行する間は、`intervalMs`に1回まで読む（PR #29のレビュー: batchごとに数え直すと、backlogの2乗の仕事になる）。
- `stop()`は、実行中のrunを中断し（取得したeventは`released`で返し、dead letterにしない）、終わるのを待ち、次を始めない。2回呼んでもよい。
- 実行の例外は、ログ（`run_error`とエラーの種類だけ）と指標に出し、loopは続ける。
- `runOnce()`・`counts()`の形は変えない。delivery に`backlog()`と`batchSize`を加える。

### 3. dead letterの再投入は、今は作らない

- dead letterは、`alert`のログ（既存）、`audit_delivery`の`dead_letter`（理由ごと）、`audit_outbox_dead`のgaugeで見える。閾値と通知はホストの監視基盤で設定する（ADR-018）。
- **再投入の経路は作らない。** 理由:
  - 今のdead letterの理由は、`rejected`（eventの形・大きさ・4xx）、`stored_invalid`、回数切れである。前の2つは、送り直しても同じ結果になる。
  - 回数切れの原因は、実際の配送先で決まる。実Retracedとの結合（I1-09）の結果を見てから、経路（新しいeventIdで写すか、行の状態を戻すか）とその監査を決める。
- 行の不変（triggerが、配送済み・dead letterの行の変更を拒否）は変えない。

### 4. deny・readは、参照ホストの監査eventにしない（ホストのpolicy）

05 §3は「read/denyの記録要件はホストのpolicyで区別」とする。参照ホストのpolicyは次のとおり。

- **監査event（outbox）にするもの:** 確定した変更。更新・PAPの公開と有効化・membershipの剥奪で、変更と同じcommitに書く（ADR-041、ADR-042、ADR-044）。
- **監査eventにしないもの:** 読取りと拒否。要求ごとのログ（correlation ID、run・判定のevidence、`shadow_diff`）と、指標（enforcementの`authz_decision`、`host_request`）で見る。
- 参照ホストには、「監査必須の読取り」はない。そのため、05 §3の「記録できない場合は返却前に停止」が当たる経路はない。
- 実際のホストが読取りや拒否の監査を要するなら、そのホストのpolicyとして加える。そのときは、eventを返却の前に書き、書けなければ返さない。

## Alternatives

- **contracts/11 §3のMetricsPortに名前を加える:** 契約は凍結したパックにある。ホストの名前はホストのportに置く。
- **各経路で個別にincrementする:** ログと指標がずれ得る。数え漏れを試験で見つけにくい。
- **ログの集計（ログ基盤）だけで指標にする:** ホストごとに集計の規則が要る。portにすれば、ラベルの規則をここで固定できる。
- **dead letterを自動で再投入する:** rejectedは同じ結果を繰り返す。回数切れは、原因が分かる前に再投入すると、配送先の負荷を増やす。
- **すべての読取りと拒否をoutboxに書く:** 読取りごとに書込みが増え、05 §3もホストの選択とする。件数は指標で見る。

## Security invariants

- INV-14: 指標のラベルは固定のコードだけ。IDと値を含まない（試験で確かめる）。
- 指標の失敗は判定と応答を変えない（ADR-018）。
- loopの停止は、取得したeventをdead letterにしない。配送の失敗は、確定した変更を変えない（ADR-043）。

## Compatibility

- `hostMetrics`を渡さなければ、今までと同じ。既存の試験は、変更なしでpassする。
- 表に部分index`audit_outbox_dead`を加える（新しいDBで作る）。
- `openOutboxDelivery`の結果に`backlog()`と`batchSize`を加える。`runOnce()`・`counts()`の形は変えない。

## Verification evidence

I1-08d（[記録](../measurements/I1-08d-host-metrics-and-delivery-loop.md)）。実loopback HTTPと実SQLiteで、ログの結果と指標の一致、ラベルにIDがないこと、portの失敗、loopの連続実行・停止・例外、backlogのgaugeとquery plan、欠陥注入。

## Rollback

`hostMetrics`を渡さない。loopを使わず、ホストのアプリが`runOnce`を呼ぶ（I1-07と同じ）。
