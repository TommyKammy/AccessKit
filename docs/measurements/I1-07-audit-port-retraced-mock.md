# I1-07 | 監査portとRetraced adapter（mock契約）

- 実施日: 2026-12-05 JST
- ブランチ: `i1/07-audit-port`（main `3b27a13`の上）
- 受入: I06（audit event: 原文なし、不変scope、outboxの原子性。I1-07の分は固定scope・retry・mockでの契約試験）
- 関係: ADR-010、ADR-041、ADR-042、ADR-043（新規）、05 §3、INV-14、INV-15、G0-02の残課題（Retracedの保守状況）
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite 3.54.1）、pnpm 12.23.0、TypeScript 6.0.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/audit`（新規、製品パッケージ`@accesskit/audit`、private） | `src/event.ts`: 閉じたeventの型と`validateAuditEvent`。`src/sink.ts`: `AuditSink`と分類した結果の型。`src/retraced.ts`（サブパス`./retraced`）: `createRetracedSink`、`retracedEventOf`、`DEFAULT_CRUD`、`RETRACED_API`。依存なし |
| `packages/audit/test`（新規、24件。うち5件はPR #25のレビューで追加） | `event.test.mjs`（9件）、`retraced.test.mjs`（15件）、`support.mjs`（ホストの3種類のevent） |
| `test/support/retraced-mock.mjs`（新規） | Retraced Publisher APIのmock（loopbackのHTTP、§3） |
| `examples/reference-host/src/audit.mjs`（新規） | `openOutboxDelivery`（取得・確認・送信・記録、ADR-043 §4） |
| `examples/reference-host/src/db.mjs` | `audit_outbox`に`delivered_ref`・`next_attempt_at`・`lease_until`・`last_error`・`dead_at`とCHECK。未完了の行の部分index。trigger: 配送済みとdead letterの行は不変、`attempts`は減らない |
| `examples/reference-host/test/audit.test.mjs`（新規、13件。うち2件はPR #25のレビューで追加） | §4、§6 |
| `scripts/check-boundaries.mjs` | `audit`（pure、依存なし） |
| `scripts/package-check.mjs` | パッケージ`@accesskit/audit`（依存・peerなし）。bundle `audit-port`・`audit-retraced` |
| `test/consumer/app.mjs`・`app.ts` | 公開面（ルートとサブパス）、深いimportの拒否、インストールしたadapterでの1件の配送（fetchはプロセス内）、型の検査 |
| `package.json`・`examples/reference-host/package.json`・`tsconfig.json` | workspaceの参照 |
| ADR | ADR-043（proposed）を追加。ADR-010・ADR-041・READMEを更新。G0-02の記録のRetracedの行を更新 |

core・provider-casl・protector-json・enforcementのコードと、参照ホストのHTTPの経路は変えていない。

## 2. Retracedの保守状況（G0-02の残課題）

2026-12-05に、GitHub APIを`gh api`で読み取った（書込みなし）。

| 項目 | 結果 |
|---|---|
| リポジトリ`retracedhq/retraced` | archivedではない。license Apache-2.0。default branchはmain。stars 453。open issue 32件 |
| release | 最新はv1.13.1（2024-11-06）。その前はv1.13.0（2024-10-01）、v1.12.1（2024-09-10）。2024年4月〜11月に11回出たが、v1.13.1の後は出ていない |
| mainのcommit | 最新は2025-08-26（README の更新、#1873）。その前は2025-05-24の依存更新（dependabot）が続く。`pushed_at`は2026-08-07（どれかのbranchへのpush） |
| security advisory | 公開された物は0件 |
| ドキュメント`retracedhq/docs` | 最後のcommitは2025-02-21。Publisher APIのページは、endpointを`/project/{project_id}/event`と`/event/bulk`とし、`action`・`crud`・`actor`（`id`・`name`）を必須とする |
| swagger.json | v1.13.1のtagとmainで同じblob（`ee54480a9d4153aafaad2efe12a9cf850a7ddd73`）。最後にswagger.jsonを変えたcommitは`acf6d4c`（2024-11-06） |

**所見:** releaseとcommitは止まっている（最後のreleaseから2年以上）。監査portはRetracedに依存しないので、I1-09の実結合でRetracedを採るか、別のadapterにするかを決める（05 §3「懸念があれば監査portの別adapterを候補にする」）。

## 3. mockの契約

`test/support/retraced-mock.mjs`は、swagger.json（v1.13.1）の要求の形に従い、それより厳しく検査する。adapterが公開された形からずれれば、ここで失敗する。

- **swaggerどおり:**
  - `POST /publisher/v1/project/{projectId}/event`、`Authorization: token=<token>`、`application/json`。
  - CreateEventRequestの`action`（文字列）と`crud`（c/r/u/d）が必須。
  - actorがなければ`is_anonymous`は`true`（swaggerの説明）。
  - 応答は201 `{id, hash}`（32桁と64桁のhex）。
- **swaggerより厳しく:**
  - swaggerが列挙するキーだけを許す（Retraced自体は`additionalProperties: true`）。
  - 文字列の項目は文字列だけ。`fields`は文字列の値だけ。
  - actorには`id`と`name`（ドキュメントの必須項目）。
- **故障の注入:** 要求ごとに、状態コード（headerと本文つき）、redirect、接続の切断、遅延を入れられる。受け取ったeventは、見たAuthorizationと一緒に記録する。

adapterの`RETRACED_API`は、このreleaseとblobを持つ。

## 4. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 367 tests / pass 367 / fail 0（I1-06の337件に30件を加えた）。boundariesは`audit`を含めてok |
| `node --test examples/reference-host/test/` | 113 tests / pass 113 |
| `node --test packages/audit/test/` | 19 tests / pass 19 |
| `node --test examples/reference-host/test/audit.test.mjs packages/audit/test/`（5回続けて） | 5回ともfail 0 |
| `pnpm run package:check` | ok（exit 0）。`@accesskit/audit`のtarballは10ファイル、8,439 bytes。consumerの実行と型の検査はok。bundle `audit-port`はgzip 1,326 bytes（`@accesskit/audit`だけ）、`audit-retraced`は2,896 bytes（`@accesskit/audit`だけ） |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | ok |

`pnpm run bench`は実行していない。core・enforcementのコードは変えていないため。実Retracedには接続していない（I1-09）。

| 試験 | 内容 |
|---|---|
| eventの形（`event.test.mjs`） | ホストの3種類のevent（ticketの更新、公開、有効化。前のrevisionが`null`の物も）が通り、凍結した複製を返す。<br>・どの階層でも未知のキーは不可で、pathにキーの名前を出さない（`event.scope.*`）。<br>・必須キーの欠落は、そのpath。<br>・自由文・空白・非ASCII・長すぎる値・形の違う時刻とdigest・0や小数のrevision・数値のversion・空や重複のchangedFieldsは不可。pathはキーと添字だけ。<br>・decisionの出所は1つだけ（policyRefか、`authority`と`permission`の両方）。<br>・plain object以外、例外を投げるgetter・Proxyは`invalid`（例外は外に出ない） |
| 対応付け（`retraced.test.mjs`） | ticketの更新、公開、有効化（前のrevisionあり・なし）の要求の本文が、ADR-043 §2の表と完全に一致する。<br>・denyや確定以外は`is_failure: true`。<br>・表にない`action`は送らない。継承したcrudの表の項目は使わない。<br>・どの本文もmockの検査を通る |
| mockの厳しさ | 未知のキー、crudの値、数値のfield、nameのないactor、actorなしで`is_anonymous`なし、targetの未知のキー、時刻でない`created`をmockが拒否する |
| 配送 | project IDをpathでencodeした1回のPOST、`Authorization: token=…`、`application/json`。receiptはmockのidとhash。pathの前置きと末尾の`/`。<br>・同じeventを2回送ると、Retracedのeventは2件で、`fields.eventId`とhash（同じbytes）は同じ（受信側はeventIdで重複を除ける） |
| 応答の分類 | ADR-043 §3の表の全行（429と`Retry-After`の秒・HTTP-date・上限、503、500、408、401、403、404、413、400、422、409、304、202、201で本文がJSONでない・idが不正・64 KiB超、200でidとhash）。<br>・結果は凍結し、本文・tokenを含まない。<br>・違うtoken、違うprojectは`retry`（dead letterにしない） |
| redirect・中断 | redirectは拒否し、転送先には何も届かない。<br>・deadlineは`timeout`、取消しは`aborted`（理由のメッセージは出ない）、中断済みなら送らない。<br>・切断と接続拒否は`network` |
| 壊れたfetch | headerの読取り・本文の読取り・本文を閉じる処理が例外を投げても、分類した結果を返す。状態の読取りの例外は`sink_error`、fetchの同期の例外は`network`。表にない`action`はfetchを呼ばない |
| 設定 | ftp、資格情報つき、query・fragmentつき、schemeなしのbase URL、空や空白入りのproject ID・token、長すぎるtoken、fetchなし、ラベルでないcomponent・versionは、作成時にTypeError。メッセージにtokenを出さない |
| 端から端まで（`audit.test.mjs`） | HTTPでticketの更新、公開、有効化を行い、outboxの3件を`runOnce`でmockへ送る。<br>・各1回届き、`attempts`は1、`delivered_ref`はmockのid、groupはtenant。<br>・値・文書・tokenは、送った物にもログにもない。operationIdは送るが（05 §3のoperationの証跡）、ログには出さない |
| commitは変わらない | 配送先が落ちていても、ticketのversion、receipt、`GET /v1/operations/:id`は確定のまま。eventは`network`で次の試行を待つ |
| 再試行 | jitterの両端で、試行1は`[500, 1000)` ms、試行2は`[1000, 2000)` ms。`Retry-After`（30秒）はbackoffより優先し、上限は`maxDelayMs`。期限前は取得しない。5回目に届き、eventIdは同じ。ログに結果・分類・回数・次の試行 |
| dead letter | 400は1回でdead letter（`invalid_event`）、`maxAttempts`回の503もdead letter（`unavailable`）。どちらも残り、`alert: audit_dead_letter`をログに出し、以後は取得しない。本文の内容はログに出ない |
| 固定scope | 行と違うtenantのevent、行と違うeventIdのevent、余分なキーのevent、配列は送らず、dead letter（`stored_invalid`）。org-bの行のorg-bのeventは、groupをorg-bとして届く |
| lease | 1つ目のworkerが送信中の間（lease内）、2つ目のworkerは取得しない。1回だけ届く |
| 失った結果 | 送信の後にworkerが止まった場合、lease内は送らず、leaseの後に同じeventIdで送り直す。Retracedには2件（同じhash）、行は`attempts` 2で、2件目のidを持つ |
| 停止とdeadline | 自分の`signal`の中断はleaseを外して戻し、dead letterにしない。中断済みなら取得しない。deadlineは`timeout`の再試行（最後の試行ならdead letter） |
| sinkの異常 | 例外、portにない状態、未知の理由は`sink_error`の再試行。メッセージはログに出ない |
| DBの規則 | 配送済み・dead letterの行の変更、`attempts`の減少、配送済みかつdead letter、未配送の`delivered_ref`、分類にない`last_error`（例: 接続先のアドレス）を拒否する。eventの中身の変更は、I1-05のtriggerか不変のtriggerが拒否する |
| 設定 | sinkなし、`leaseMs`が`deliveryTimeoutMs`以下、`maxAttempts`が0は、開くときに拒否する |

## 5. 欠陥注入

1か所ずつ壊し、関係する試験のファイルを実行した（パッケージは作り直した。実行後に元に戻した）。

| 壊した箇所 | 試験 | 結果 |
|---|---|---|
| 取得でleaseを付けない | `audit.test.mjs` | fail 2 |
| 送信前のtenantの照合をなくす | `audit.test.mjs` | fail 1 |
| 送信前のeventIdの照合をなくす | `audit.test.mjs` | fail 1 |
| 停止の中断もdead letterにする | `audit.test.mjs` | fail 1 |
| `Retry-After`を無視する | `audit.test.mjs` | fail 1 |
| jitterをなくす | `audit.test.mjs` | fail 2 |
| `maxAttempts`を1つずらす | `audit.test.mjs` | fail 1 |
| 配送済み・dead letterを不変にするtriggerをなくす | `audit.test.mjs` | fail 1 |
| adapterでredirectを追う | `retraced.test.mjs` | fail 1 |
| 401をdead letter（`rejected`）にする | `retraced.test.mjs` | fail 2 |
| fetchの例外をすべて`network`にする（deadline・取消しを区別しない） | `retraced.test.mjs` | fail 1 |
| eventの未知のキーを許す | `event.test.mjs` | fail 1 |
| decisionの出所が1つであることを確かめない | `event.test.mjs` | fail 1 |

試験を書いている間に、portの形でないsinkの応答で、配送の記録が例外になる誤りが見つかった。`retryAfterMs`がないとき、次の試行の時刻がNaNになっていた。直した後、その試験はpassする。

## 6. PR #25のレビューの修正

§4の表と件数は、レビューの前の結果である。修正の後の結果は、この節の最後に書く。

**指摘1（P2）: catalogで有効な識別子のeventを拒否する。** resource type・action・変えたfieldの名前を、eventのtypeと同じ名前の構文（先頭は英字、64文字まで、`_`の連続は不可）で検査していた。catalogの識別子（contracts/catalog.schema.json）は、先頭の数字、`_`の連続、128文字までを許す。`3DModel`や`custom__field`を使うホストは、eventを配送できなかった。

- **修正:** catalogに由来する3つの値は、catalogの識別子の構文で検査する。eventのtypeとホストの権限は、今の名前の構文のまま。
- **試験:** `3DModel`、128文字、`2fa_reset`、`custom__field`・`9lives`・`with-dash`が通り、129文字、`.`を含む値、`_`で始まるactionは通らない。修正の前は失敗した。

**指摘2（P2）: receiptを読む前に、本文全体をbufferする。** `res.text()`で本文全体を読んでから、64 KiBを確かめていた。大きな成功の応答は、配送するホストのメモリを使い切り得る。

- **修正:** 本文はstreamとして少しずつ読み、64 KiBを超えたら読むのをやめて閉じる（配送は成功、receiptなし）。streamのない応答からは読まない。`FetchResponseLike`から`text()`を除いた。
- **試験:** 16 KiBずつ終わりなく返す本文で、読んだのは5回以下、閉じたのは1回で、結果は`delivered`。実際の`Response`ではreceiptを読み、streamのない応答ではreceiptなし。修正の前は失敗した。

**指摘3（P2）: sinkが答えないと、deadlineが効かない。** sinkにsignalを渡すだけだったので、signalを無視して答えないsinkでは、`runOnce`が止まり、以降のeventも停止も待たされた。

- **修正:** 送信をsignalと競わせる（ADR-043 §4の3）。deadlineが先なら`timeout`、自分の停止なら戻す。遅れて来た答えは捨てる。
- **試験:** 答えないsinkで、2件とも`timeout`の再試行になり、`runOnce`は返る。停止も、答えないsinkで戻す。修正の前は5秒で時間切れになった。

**指摘4（P2）: 取得のたびに、outboxの履歴をすべて走査する。** 取得の条件を支えるindexがなく、配送済みの行が増えるほど、書込みロックの下での取得が遅くなっていた。

- **修正:** 未完了の行だけの部分index `audit_outbox_pending (created_at, event_id)`を加えた。
- **試験:** 取得のSQLの`EXPLAIN QUERY PLAN`が、このindexを使い、並べ替えの一時B-treeがない。indexを外すと、`SCAN audit_outbox`と`USE TEMP B-TREE FOR ORDER BY`になり、試験は失敗した。

**指摘5（P2、2回目のレビュー）: 変えたfieldの数の上限が64。** policyのgrantが列挙できるfieldは64まで（policy.schema.jsonの`$defs.grant.fields`）だが、authorizeは一致したgrantのfieldを合わせる。catalogのresource typeは256 fieldまで持てる。複数のgrantで許された65 field以上の更新のeventは、検査を通らず配送できなかった。

- **修正:** 上限をcatalogの256にした。
- **試験:** 64・65・256 fieldが通り、257は通らない。修正の前は65で失敗した。複数のgrantを持つpolicyでの、ホストの端から端までの試験は加えていない（64 fieldを超えるcatalogのfixtureがないため。eventの検査の上限を直接試した）。

**指摘6（P2、3回目のレビュー）: 非ASCIIのreceiptが、別のASCIIの値に書き換わる。** 本文の非ASCIIのbyteを`?`に置き換えていたので、`{"id":"é","hash":"h"}`の応答から`receipt.id === '??'`ができ、`delivered_ref`に作られた値が残った。

- **修正:** 非ASCIIのbyteは、receiptのIDとhashに使えない文字（U+0080）に置き換える。IDかhashに非ASCIIがあればreceiptを捨てる（配送は成功）。本文の他の場所の非ASCIIは、receiptに影響しない。
- **試験:** IDかhashに非ASCIIを含む3つの本文はreceiptなし、`note`だけに非ASCIIがある本文はreceiptあり。修正の前は`??`を返した。

**指摘7（P2、3回目のレビュー）: 数字でないresource versionのeventを拒否する。** resource versionを1〜19桁の数字に限っていたが、coreは不透明なtoken（可視ASCIIの1〜256文字）として受ける（`authorize`の`isOpaqueToken`）。`rev-a`やUUIDのversionを使うホストは、認可できてもeventを配送できなかった。

- **修正:** resource versionは、他の不透明IDと同じ規則（可視ASCIIの1〜256文字）にした。
- **試験:** `rev-a`、UUID、`W/"etag"`、20桁の数字、256文字が通り、空白入り・257文字・空・数値は通らない。修正の前は失敗した。

**結果（修正の後）:**

| コマンド | 結果 |
|---|---|
| `pnpm test` | 374 tests / pass 374 / fail 0 |
| `node --test packages/audit/test/ examples/reference-host/test/audit.test.mjs` | 37 tests / pass 37 |
| `pnpm run package:check` | ok。bundle `audit-retraced`はgzip 3,048 bytes |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1`） | ok |

## 7. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | 実Retracedとの結合: digestを固定したコンテナ、実配送、閲覧scope（ViewerTokenとgroup）、`fields.eventId`での受信側の重複処理の実測。Retracedを採るか、別のadapterにするか（§2） | I1-09 |
| 2 | 未知の結果（`timeout`・`unknown_response`）の照合。今は同じeventIdで送り直すだけ。Retracedの検索APIで`fields.eventId`を探してから送るかどうか | I1-09 |
| 3 | dead letterの運用: 再投入の経路（今は行が不変で、再投入できない）、通知先（今はログの`alert`だけ）、件数の指標 | I1-08（Gate）までに要否を判断 |
| 4 | 配送の間隔・停止の組込み（今は`runOnce`だけで、ホストのアプリが呼ぶ）、配送の遅れ・再試行・dead letterの指標 | I1-08 |
| 5 | bulk endpoint（件数が多いとき） | 必要になってから |
| 6 | 拒否（deny）・読取りの監査event（05 §3「read/denyの記録要件はホストのpolicyで区別」）。今のeventは確定した操作だけで、`reason code`を持たない | I1-08の第二fixtureで要否を判断 |
| 7 | PostgreSQLでの取得（`FOR UPDATE SKIP LOCKED`など）とlease | I3-01 |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 8. 依存差分

外部依存の追加はない。lockfileの差分は、workspaceのリンク（ルートのdevDependenciesと参照ホストの`@accesskit/audit`、`packages/audit`のimporter）だけ。

## 9. 安全上の残余リスク・未検証

- **実Retracedは未検証:** mockはswaggerとドキュメントに基づく。実際のサーバーの検証（例: 未知のキー、`created`の形式、応答の本文）とは違い得る。I1-09で確かめる。
- **Retracedの保守:** releaseとcommitが止まっている（§2）。脆弱性が見つかっても、修正が出ない可能性がある。
- **重複:** at-least-onceで、Retracedに冪等キーはない。`timeout`・切断・失った結果では、同じeventIdのeventが重複して保存され得る。受信側（閲覧側）の重複の扱いは未実測。
- **tokenの扱い:** publisherのtokenはadapterの設定（メモリ）にあり、Authorization headerだけで送る。結果・ログ・エラーには出さない。保管・ローテーションはホストの責任で、参照ホストには設定の経路がない（試験だけ）。
- **平文のHTTP:** base URLは`http:`も許す（loopbackのmockのため）。本番でTLSを強制するのはホストの設定。
- **401・404は再試行:** tokenの失効やprojectの設定ミスの間、eventは`maxAttempts`までの再試行の後、dead letterになる。既定値（12回、初回1秒、2倍ずつ）だと、11回の待ち（1〜1,024秒、jitterで半分〜全部）の合計はおよそ17〜34分で、その後dead letterになる。tokenのローテーションの切替えなど、それより長い停止に合わせるには`maxAttempts`・`maxDelayMs`をホストで決める（§7の引継ぎ#3）。
- **dead letterは不変:** 再投入できない（§7の引継ぎ#3）。
- **時刻:** `next_attempt_at`・`lease_until`はホストの時計で、ISO 8601の文字列として比べる。時計が戻ると、再試行やleaseの期限が延びる。
- **`fields`はRetracedで検索・表示される:** policyのdigest、主体のID、変えたfieldの名前、operationIdはRetracedに保存される。値と文書は送らない。
- **ADR-043はproposed:** 採否はPOが決める。
