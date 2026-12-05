# I1-08d | 参照ホストの運用指標、outbox配送のloop、dead letterとdeny・readの監査の扱い

- 実施日: 2026-12-06 JST
- ブランチ: `i1/08d-metrics-delivery`（main `39b4dca`の上）
- 受入: 04 §4（運用指標）、05 §3（read/denyの記録要件はホストのpolicy、dead letter + 運用通知）
- 関係: I1-08の分割（[I1-08a](I1-08a-host-resource-types.md) §1）の4つ目、ADR-046（proposed）、ADR-018。引継ぎ: I1-01 #4、I1-02 #5、I1-03 #5、I1-04 #3、I1-05 #2・#4、I1-06 #7、I1-07 #3・#4・#6、I1-08c #1
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite 3.54.1）、pnpm 12.23.0、TypeScript 6.0.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/src/metrics.mjs`（新規） | ホストの指標port（`hostMetrics`: `increment`、任意の`gauge`）。<br>・ログの項目から指標を作る`metricOf`と、ログと指標を一緒に出す`countingLog`。<br>・ラベルは固定のコードだけ。それ以外は`other`。<br>・portの例外・rejectは`metrics_error`のログにし、応答を変えない |
| `src/host.mjs` | `createHost`が`hostMetrics`を受ける。ホストのログを`countingLog`で包む |
| `src/pap.mjs` | `openPolicySource`が`hostMetrics`を受ける（`policy_refused`） |
| `src/audit.mjs` | `openOutboxDelivery`が`hostMetrics`を受ける（取得の決着ごと）。<br>・`backlog()`（未完了・dead letterの件数と、最も古い未完了の作成時刻）と`batchSize`を加えた。<br>・配送のloop`startDeliveryLoop`（新規）。<br>・`runOnce()`・`counts()`の形は変えていない |
| `src/db.mjs` | 部分index`audit_outbox_dead`（dead letterの件数を、履歴を読まずに数える） |
| `test/metrics.test.mjs`（新規、11件。うち2件はPR #29のレビューで追加） | §4、§9 |
| ADR | ADR-046（proposed）を追加。READMEを更新した |

製品パッケージは変えていない。`hostMetrics`を渡さなければ、振る舞いは変わらない。既存の135件は、変更なしでpassする。

## 2. 指標（ADR-046 §1）

| 名前 | 種類 | ラベル | 引継ぎ |
|---|---|---|---|
| `host_request` | counter | `route`・`result`・`reason` | I1-01 #4（`no_policy`・`host_error`）。<br>I1-02 #5（`no_policy`・`unsupported`・`page_refused`）。<br>I1-03 #5（`cursor_refused`の理由、`unsupported`の`filter_not_shown`）。<br>I1-04 #3（`rejected`の`stale`・`busy`・`conflict`、`commit_unknown`）。<br>I1-05 #4（`rejected`の`duplicate`、`operation_conflict`、`replayed`）。<br>I1-08c #1（`unsupported`の`host_condition`） |
| `shadow_diff` | counter | `resourceType`・`action`・`direction`・`host` | I1-08c #1（型・action・向きごと、既存ホストの`error`） |
| `policy_refused` | counter | `reason` | I1-06 #7 |
| `audit_delivery` | counter | `result`・`reason` | I1-07 #3・#4（再試行・dead letter） |
| `audit_delivery_loop` | counter | `result` | I1-07 #4 |
| `audit_outbox_pending`・`audit_outbox_dead`・`audit_outbox_oldest_pending_ms` | gauge | なし | I1-07 #3・#4（件数、配送の遅れ） |

- **ログから数える:** ホストがログに出す結果は、すべて同じコードで1件の指標になる。ログに出ない拒否（§8）は数えない。
- **ラベル:** correlation ID・tenant・主体・resource・event・operationのID、値、エラーの文言は入らない。tenantはラベルにしない（ADR-018の既定）。
- **reason:** 短いコードか、compilerの拒否の`<reasonCode>/<stage>`（例: `INVALID_POLICY/schema`）。それ以外は`other`（PR #29のレビュー）。
- **backlogのgauge:** portに`gauge`があるときだけbacklogを読む。batchが満ちて続けて実行する間は、`intervalMs`に1回まで（PR #29のレビュー）。

## 3. 判断（ADR-046 §3・§4）

| 引継ぎ | 判断 |
|---|---|
| I1-07 #3（dead letterの再投入） | **今は作らない。** 件数（`audit_delivery`の`dead_letter`、`audit_outbox_dead`）と、既存の`alert`ログで見る。<br>・rejectedと`stored_invalid`は、送り直しても同じ結果になる。<br>・回数切れの原因は配送先で決まるので、実Retracedとの結合（I1-09）の後に、経路と監査を決める |
| I1-05 #2、I1-07 #6（deny・readの監査event） | **参照ホストのpolicyでは監査eventにしない。** 確定した変更（更新・PAP・membershipの剥奪）だけをoutboxに書く。<br>・読取りと拒否は、要求ごとのログと指標で見る。<br>・参照ホストに「監査必須の読取り」はない |
| I1-07 #4（配送の間隔と停止） | `startDeliveryLoop`（§1）を加えた |

## 4. 検証

| コマンド | 結果 |
|---|---|
| `node --test examples/reference-host/test/` | 144 tests / pass 144（I1-08cの135件に、§4の9件を加えた） |
| `node --test examples/reference-host/test/`（PR #29のレビューの修正の後） | 146 tests / pass 146 |
| `node --test examples/reference-host/test/metrics.test.mjs`を8回 | 8回とも fail 0（時間に依存する試験の安定性） |
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 403 tests / pass 403 / fail 0 |
| `pnpm test`（PR #29のレビューの修正の後） | 405 tests / pass 405 / fail 0 |
| `node --test examples/reference-host/test/metrics.test.mjs`を8回（修正の後） | 8回とも fail 0 |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | ok |

`pnpm run package:check`と`pnpm run bench`は実行していない。製品パッケージは変えていないため。

| 試験（`test/metrics.test.mjs`） | 内容 |
|---|---|
| ログの項目と指標 | 15種の項目（`no_policy`、`unsupported`の理由、`page_refused`、`rejected`の`busy`、`commit_unknown`、`invalid_policy`、`shadow_diff`の両方の向き、`policy_refused`、配送の結果、loopの例外）が、期待した名前とラベルになる。<br>・IDを含むroute、空白を含む理由は`other`。<br>・`alert`の行、`metrics_error`、resultのない項目は数えない |
| ホストの要求 | Projectのホスト（既存ホストの認可あり）で10の要求（両方が許す、既存ホストだけ、AccessKitだけ、policyのないtenant、一覧、発行していないcursor、versionの競合、確定、再送、別の内容）。<br>・`host_request`が、ログの結果と同じ順・同じコードで1件ずつ。<br>・`shadow_diff`は2件（`host_only`、`accesskit_only`）。<br>・全ラベルが固定のコードの形で、token・correlation ID・project・主体のID・tenant・値を含まない。ラベルはfreeze |
| `policy_refused` | 別のcatalogでcompileしたrevisionが有効なDB。404で、`policy_refused`（`catalog_changed`）と`no_policy`を数える |
| portの失敗 | 例外を投げるport、rejectするportで、10の要求の状態がportなしと同じ。<br>・`metrics_error`のログ（指標の名前だけ、エラーの文言なし）。`host_error`はない。<br>・形の違うport（4種）は、ホストの作成時にTypeError |
| loopの連続実行 | 5件、batch 2、間隔60秒。<br>・batchが満ちた実行の後に続けて実行し、5件をすぐに配送する（間隔を待たない）。<br>・sinkへの同時の送信は最大1。<br>・gaugeはpending 0、dead 0、経過0。<br>・`stop()`は2回呼べて、その後に実行はない |
| 送信中の停止 | sinkが中断まで答えない。<br>・`stop()`で中断し、`released`（`aborted`）を数え、行は attempts 1・lease なし・dead letterでない。<br>・停止の後にsinkは呼ばれない |
| dead letterと再試行 | rejectedは`dead_letter`（`client_error`）とalert、再試行は`retry`（`unavailable`）。<br>・gaugeはdead 1、pending 1、最も古い未完了の経過は59,000 ms |
| 実行の例外 | 1回目の`runOnce`が例外。<br>・`run_error`のログ（エラーの種類だけで、文言やpathはない）と指標。loopは続ける。<br>・形の違うloop（4種）はTypeError |
| backlogのquery plan | 3つの副問合せがすべて部分index（`audit_outbox_pending`・`audit_outbox_dead`）を使う |

## 5. 欠陥注入

ソースの1か所ずつを壊し、`test/metrics.test.mjs`を実行した（実行後に元に戻した）。

| 壊した箇所 | 結果 |
|---|---|
| `countingLog`が数えない | fail 7 |
| `shadow_diff`の向きを逆にする | fail 2 |
| routeのラベルを検査しない | fail 1 |
| reasonのラベルを検査しない | fail 1 |
| portの例外を捕まえない | fail 1（`--test-force-exit`で実行。付けないと、答えのない要求の接続が残り、processが終わらない） |
| portのrejectを扱わない | fail 1 |
| policy sourceが数えない | fail 1 |
| 配送が数えない | fail 3 |
| loopが続けて実行しない（常に間隔を待つ） | fail 1 |
| `stop()`が実行中のrunを中断しない | cancelled 1（試験の時間切れ、10秒） |
| `stop()`が実行の終わりを待たない | fail 1 |
| 実行の例外を捕まえない | fail 1 |
| 最も古い未完了の経過で、時計を見ない | fail 1 |
| 部分index`audit_outbox_dead`を作らない | fail 1 |
| ホストが数えない | fail 3 |

## 6. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | Gateの報告: I01〜I08・I10の証跡、10万行の一覧のp95、一覧のN+1（I1-02 #4）、比較の報告（I1-08c #2） | I1-08e |
| 2 | dead letterの再投入の経路とその監査（実際の配送先での回数切れの原因を見てから） | I1-09の後（POの判断） |
| 3 | ルーティングの前の拒否（414・404・405・401、形の違うquery・本文）をログと指標に出すか | 必要になってから |
| 4 | 指標の閾値と通知（拒否率の急増、`shadow_diff`、dead letter、配送の遅れ） | ホストの監視基盤（ADR-018） |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 7. 依存差分

なし（lockfileの差分もない）。

## 8. 安全上の残余リスク・未検証

- **ログに出ない拒否は数えない:** 長すぎるURL（414）、routeでない（404）、methodが違う（405）、認証がない（401）、形の違うquery・本文（400）は、今もログに出さず、指標にもならない。
- **ラベルの値の検査は形だけ:** `reason`・`result`はホストのコードが決める値で、要求の値は入らない。短いコードの形でない値は`other`にするが、コードの形をした値の意味は検査しない。
- **gaugeはloopの実行ごと:** 実行の間（最大`intervalMs`）は前の値のまま。続けて実行する間も、`intervalMs`に1回だけ読む。loopを使わず`runOnce`を呼ぶホストと、`gauge`のないportには、gaugeは出ない。
- **portの失敗のログ:** 失敗した指標1件ごとに1行。要求のログと同じ量で、間引かない。
- **dead letterは再投入できない:** 行は不変のまま。必要なら、I1-09の後に経路を決める。
- **deny・readの監査:** 参照ホストのpolicyとして、監査eventにしない。実際のホストが要するなら、そのホストで加える（ADR-046 §4）。
- **単一process:** 試験は1つのprocessで行った。複数のloopが同じDBを配送するときの排他は、取得のleaseに任せる（I1-07で試験済み）。loop自体は1つのprocessの中で1回ずつ。
- **ADR-046はproposed:** 採否はPOが決める。

## 9. PR #29のレビューの修正

| 指摘（Codex、P2） | 修正 | 試験・欠陥注入 |
|---|---|---|
| compilerの拒否の理由（`INVALID_POLICY/schema`等）が`/`を含むので、`policy_refused`とPAPのrouteの`host_request`で、すべて`other`になる | `reason`のラベルは、短いコードか`<コード>/<英小文字のstage>`を通す（`metrics.mjs`の`REASON`）。他のラベルは変えない | ホストのcompilerの実際の拒否（2種）の理由が、`invalid_policy`と`policy_refused`のラベルにそのまま残る。`a/b/c`・`X/Stage`・`/schema`・`X/`・空白を含む値は`other`。<br>・`/`を拒む、`/`の後を何でも通す: それぞれ fail 1 |
| `gauge`のないport（またはportなし）でも、実行ごとにbacklogを数える。続けて実行する間は、batchごとに未完了の行を数え直すので、backlogの大きさの2乗の仕事になる | portに`gauge`がなければbacklogを読まない。続けて実行する間（次の実行が0 ms後）は、`intervalMs`に1回まで読む。最後の実行（次を待つとき）は必ず読む | 5件・batch 1・間隔60秒（6回の実行）で、backlogを読む回数は、portなし0、`increment`だけ0、`gauge`あり2（最初と最後）。最後のpendingのgaugeは0。<br>・`gauge`の有無を見ない、続けて実行する間も毎回読む: それぞれ fail 1 |

