# E1-03 | 最小監査evidenceと運用指標

- 実施日: 2026-12-04 JST
- ブランチ: `e1/03-audit-evidence-metrics`（main `48065f5`の上）
- 受入:
  - E03（証跡と例外: raw本文・tokenなし、commitとは別）
  - E05（運用指標: reasonCode別件数・provider error・stale再試行・Detector結果を原文・ID・属性値なしで出力。送出失敗が判定に影響しない）
- 範囲（backlog）: 安全な内部結果、rawなし、MetricsPort（ADR-018）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3、esbuild 0.28.2

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/enforcement/src/evidence.ts`（新規） | `MetricsPort`（contracts/11 §3に名前2つ・ラベル2つを追加）、`METRIC_NAMES`、`DecisionRecord`・`ProtectionRecord`と、それを作る関数。plan の`metrics`を1回だけ読み、例外を握りつぶして件数を数える`meterOf` |
| `src/read.ts` | すべての結果に`evidence`（`ReadEvidence`）。判定・保護・再試行を記録し、結果が決まった後に指標をまとめて送る。planに`metrics` |
| `src/write.ts` | すべての結果に`evidence`（`WriteEvidence`、応答は`ResponseEvidence`）。planに`metrics` |
| `src/common.ts` | `runFinalCheck`は、最終チェックがないときに`'none'`を返す（認可確定点を`decision`と記録するため） |
| 参照ホスト | ログを`{ correlationId, route, result, evidence }`にした。`createHost`に任意の`metrics`を加えた |
| 試験 | 新規: `packages/enforcement/test/evidence.test.mjs`（14件）、`test/support/evidence-check.mjs`（evidenceと指標の検査。単体・性質試験で共有）。E1-01・E1-02の性質試験に、evidence・指標の検査とportの振舞いを加えた。参照ホストに1件。既存の試験・consumerを、結果の形の追加に合わせた |
| ADR | ADR-030（proposed）を追加した。一覧とREADMEを更新した |

## 2. 仕様（ADR-030）

**evidence**（すべての結果に付ける。freeze済み）

| 項目 | 内容 |
|---|---|
| 含めないもの | 本文、fieldの値、入力、属性値、ホストの例外（名前・message・stack）、tenant・principal・resourceのID、action |
| `decision` | 最後の判定。coreのevidenceから`outcome`・`reasonCode`・`policyRef`・`catalogRef`・`providerVersion`・`principalKind`・`accessEpoch`・`resourceVersion`・`matchedRuleIds`・`ignoredRoleCount`だけを写す。denyとerrorを区別できる（E1-01の引継ぎ） |
| `protection` | 確定bytesの保護（`allow`・`redact`、profileのidとrevision）。または確定bytesがない理由（`blocked`・`error`）。`INVALID_PROFILE`のときは、偽造の値を写さないためprofileのidを入れない |
| `retry` | 1回の再試行がどこで始まったか（`authorize`・`final_check`） |
| `confirmedBy` | 配送したときの認可確定点（03 §2）。最終チェックがあれば`final_check`、なければ`decision` |
| `response` | writeの応答（`deliver`・`withheld`、その判定・保護・確定点） |
| `metricsFailures` | portが受け取れなかった件数 |

**指標**（結果が決まった後に、まとめて送る）

| 名前 | ラベル |
|---|---|
| `authz_decision` | `outcome`、allow以外は`reasonCode` |
| `provider_error` | `reasonCode` |
| `stale_retry` | `stage` |
| `protection_blocked` | `outcome`、`reasonCode`、`profileId` |
| `enforcement_result` | `operation`、`outcome`、拒否なら`stage`・`reasonCode` |
| `response_withheld` | `stage`、`reasonCode` |
| `dlp_result` | D2で送る（このIssueでは送らない） |

## 3. 検証

`pnpm test`: **244 tests / pass 244 / fail 0**（E1-02の229件に15件を加えた）。

| 受入 | 主な試験 |
|---|---|
| E03（evidenceの中身） | 単体: 配送したreadのevidenceの全項目（判定の記録の項目と順、保護、`confirmedBy: 'final_check'`）。最終チェックがなければ`decision`。loadの`NOT_FOUND`は判定なし、`NO_GRANT`はdeny、型違反の属性はerror。不正なprincipalは、ADR-022の最小のerror evidence（refsだけ）のまま |
| E03（例外） | 単体: load・最終チェック・refresh・planのgetterが、名前とmessageに秘密の文字列を持つ例外を投げても、evidenceと指標には`HOST_ERROR`しか出ない |
| E03（commitとは別） | 単体: writeの`refused`（`validate`）・`rejected`・`commit_unknown`（`HOST_ERROR`・`ABORTED`）・`committed`を区別する。応答のevidenceは、応答の判定（commit後のversion）・保護・確定点を持つ。入力の値はどこにも出ない |
| E05（件数） | 単体: 各結果の指標の列そのもの。判定ごとの`authz_decision`、STALE_CONTEXTとそれに続く判定・`stale_retry`（`authorize`・`final_check`）、`PROVIDER_ERROR`の`provider_error`、`BLOCKED_FIELD`・`INVALID_PROFILE`の`protection_blocked`、`ABORTED`・`DEADLINE_EXCEEDED`の`enforcement_result`、応答を出さなかったwriteの`response_withheld` |
| E05（送出の失敗） | 単体: portが例外を投げる、rejectするpromiseを返す、portでない（`{}`、`null`、数値、`increment`が関数でない）、`metrics`のgetterが例外を投げる。どれでも、結果・bytes・evidence（`metricsFailures`以外）は、portなしと同じである。unhandled rejectionは出ない。<br>portが中からsignalをabortし、行とplanを書き換え、ラベルを書き換え、`then`が例外を投げるobjectを返しても、結果は変わらない（結果が決まった後に送るため）。writeでは、commitは1回だけ呼ばれる |
| E03・E05（モデル） | property: E1-01の性質試験（readとwrite、ランダムなpolicy・profile・行・入力・ホストの振舞い）に、portの振舞い（なし・記録・例外・reject）を加えた。次のことを確かめた。<br>・結果は、portの振舞いにかかわらずモデルと一致する。<br>・evidenceは結果と一致し、項目は許可した鍵だけで、深くfreezeされている。<br>・evidenceの判定の記録は、モデルの最後の判定から鍵を選んだものと一致する（試験側で独立に書いた鍵の一覧）。保護の記録も一致する。<br>・evidenceとラベルに、値・ID・ホストの例外の文字列がない。<br>・`enforcement_result`は1件で、結果と一致する。`stale_retry`は再試行のときだけ1件。<br>・例外を投げるportでは、`metricsFailures`が送った件数と一致する |
| E04との組合せ（モデル） | property: E1-02の性質試験（schedulerで並べ替えた並列のread、各位置でのabortのwrite）でも、evidenceと指標を検査した。指標は実行が終わったときに送り終わっていて、その後（遅れて届いたcommitの結果の後を含む）には1件も送らない |
| 参照ホスト | ログは`correlationId`・route・`result`・`evidence`だけで、ID・本文を含まない（denyとerrorは`decision.outcome`で区別できる）。`metrics`を渡すと、4つのリクエスト（配送、`MANDATORY_DENY`、`NOT_FOUND`、`INVALID_INPUT`）の件数が届く。例外を投げるport、rejectするportでも、応答の状態と本文は同じ。既存の15件も、ログの形に合わせて通る |

- **別の件数・seed:** `AK_RUNS=20000`（約11秒）、`AK_SEED=7`、`AK_SEED=7 AK_RUNS=20000`でも全件成功した。

## 4. 実tarball consumer（Q03）

`pnpm run package:check`: **ok**。

- **tarball:** enforcementは16ファイル、13,813 bytes（E1-02は14ファイル、9,530 bytes）。dependencyは0、peerはcoreとprotector-jsonである。
- **consumer（実行）:**
  - readのallow 7件で、古い実行のevidenceが`refused`・`ABORTED`、新しい実行が`confirmedBy: 'final_check'`であることを確かめた。evidenceに、principal・resource・tenantのIDはない。
  - updateのallowで、1件目だけ例外を投げるportを渡した。指標は`authz_decision`と`enforcement_result`の2件が届き、結果は`committed`、`metricsFailures`は1だった。
- **consumer（型）:** 公開した`.d.ts`で、次のことを確かめた。
  - `ReadEvidence`・`WriteEvidence`・`DecisionRecord`・`METRIC_NAMES`の型。
  - contracts/11 §3の形のportが、`MetricsPort`に代入できること。
  - `DecisionRecord`に`principalId`がないこと、知らない指標の名前が型の誤りになること（`@ts-expect-error`）。
- **bundle（esbuild、neutral、minify、gzip -9）:**

| bundle | 内容 | bytes | gzip | 予算 |
|---|---|---:|---:|---|
| enforcement | enforcement + protector-json + core | 23,453 | 7,382 | — |
| json-protection-profile | core + provider-casl + protector-json + enforcement | 104,279 | 22,784 | 100 KiB（gzip、暫定。08 §2） |

E1-02と比べて、json-protection-profileのgzipは977 bytes増えた。

## 5. 試験が欠陥を検出すること

evidence・read・write・common・参照ホストに、28通りの欠陥を1つずつ入れた。enforcementの試験（性質試験は`AK_RUNS=300`）と参照ホストの試験を実行すると、**28通りすべてで失敗した**。

| 区分 | 欠陥 |
|---|---|
| 判定の記録 | principalのIDを残す。resourceのIDを残す。配列をfreezeしない。理由コードを落とす |
| 保護の記録・指標 | 偽造のprofileのidを使う。`protection_blocked`にprofileのidを付けない。`provider_error`を送らない。denyの指標に理由を付けない |
| port | 例外を外に出す。rejectionを処理しない。ラベルをfreezeしない。portでない値を失敗に数えない。getterの例外を外に出す |
| read | 前の試行の判定・保護を残す。最終チェックの再試行を`authorize`と記録する。`stale_retry`を送らない。常に`final_check`で確定とする。指標を実行の途中で送る。拒否した保護を記録しない。結果の指標のラベルを誤る |
| write | `response_withheld`を送らない。再試行を常に記録する。応答の判定を記録しない。`commit_unknown`の指標に理由を付けない。入力をevidenceに入れる |
| common | 最終チェックがないのに、あったとする |
| 参照ホスト | resourceのIDをログに出す。`metrics`を渡さない |

- **指標を実行の途中で送る欠陥:** 判定の直後にportを呼ぶと、portがsignalをabortしたときに結果が変わる（配送が`ABORTED`になる）。単体試験の「中から実行を変えようとするport」が検出した。

## 6. 性能

使い捨てのscriptで計測した。E1-02と同じ入力と方法である。

- **入力:** typedのcatalogで、agentのread（確定bytesは12,475 bytes。evidenceのJSONは606 bytes）。writeは2 fieldの入力で、commitはすぐに`committed`を返す。
- **方法:** callbackはasync。2,000回のwarmupの後、20,000回を測った。2回実行した。
- **metrics:** 名前と2つのラベルで`Map`の件数を増やすport。

| 実行 | 関数 | p50 | p95 | p99 | max |
|---|---|---:|---:|---:|---:|
| 1 | `enforceRead`（metricsなし） | 0.0633 ms | 0.0775 ms | 0.1163 ms | 0.5258 ms |
| 2 | `enforceRead`（metricsなし） | 0.0638 ms | 0.0718 ms | 0.1157 ms | 0.6136 ms |
| 1 | `enforceRead`（metrics） | 0.0624 ms | 0.0750 ms | 0.0795 ms | 0.5581 ms |
| 2 | `enforceRead`（metrics） | 0.0634 ms | 0.0700 ms | 0.0893 ms | 0.5744 ms |
| 1 | `enforceRead`（metrics、evidenceを`JSON.stringify`） | 0.0643 ms | 0.0748 ms | 0.0804 ms | 0.7071 ms |
| 2 | `enforceRead`（metrics、evidenceを`JSON.stringify`） | 0.0653 ms | 0.0755 ms | 0.0809 ms | 0.6368 ms |
| 1 | `enforceWrite`（metricsなし） | 0.0137 ms | 0.0169 ms | 0.0178 ms | 0.2153 ms |
| 2 | `enforceWrite`（metricsなし） | 0.0138 ms | 0.0171 ms | 0.0180 ms | 0.2656 ms |
| 1 | `enforceWrite`（metrics） | 0.0138 ms | 0.0169 ms | 0.0216 ms | 0.2840 ms |
| 2 | `enforceWrite`（metrics） | 0.0138 ms | 0.0170 ms | 0.0215 ms | 0.2653 ms |

- **portの有無:** p50の差は、計測のばらつき（約0.001 ms）の中にある。evidenceのJSON化（ログに書く場合）は、p50で約0.002 msである。
- **E1-02との比較:** metricsなしの`enforceRead`のp50（約0.063 ms）は、E1-02の記録（約0.062 ms）とほぼ同じである。evidenceを作る分は、別の日の計測のばらつきと切り分けていない。
- **範囲:** ホストのDB・ネットワークの時間、portの先（監視基盤への送信）は含まない。開発機の値なので、本番環境へ一般化しない。

## 7. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | Detectorの結果（ok・error・timeout・unsupported）を`dlp_result`（`detectorId`）で送る。Detectorの結果の原文・断片・分類をevidenceに出さない（contracts/11 §3） | D2 |
| 2 | evidenceとホストのIDを結び付けたaudit event、operation result、outbox。`commit_unknown`の照会 | I1（I1-05〜I1-07） |
| 3 | 参照ホストの`no_policy`・`host_error`（enforceReadの外の失敗）は、まだ指標に出ない | I1（参照SQLite host） |
| 4 | 統合Gate（E01〜E05をまとめた配布・negative test・性能） | E1-04 |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 8. 依存差分

外部依存の追加はなく、lockfileの差分もない。

## 9. 安全上の残余リスク・未検証

- **同期で止まるport:** portが同期で長く動くと、結果を返すのがその分だけ遅れる（結果そのものは変わらない）。portは、送信をキューに積むなど、すぐに戻る実装にする必要がある。
- **promiseを返すportの失敗:** rejectionは処理済みにするが、`metricsFailures`には数えない（結果を返す時点では分からない）。
- **profileのid:** `protection_blocked`のラベルとevidenceに、ホストが設定したprofileのidが入る。profileのidに、tenantのIDなどを入れない運用が要る。
- **evidenceの値:** `accessEpoch`・`resourceVersion`・`policyRef`・`matchedRuleIds`は残す（認可確定点の記録に要る）。epochやversionに個人を識別する値を使わない運用が要る。
- **IDの照合:** evidenceにIDがないので、どの主体・resourceの記録かは、ホストがcorrelation IDで結び付ける。結び付けを誤ると、監査の記録が誤る。
- **契約の差分:** contracts/11 §3の`MetricsPort`に、名前2つとラベル2つを加えた。§3の5つの名前だけを想定するportは、知らない名前を無視するか数える必要がある。
- **ADR-030はproposed:** 採否はPOが決める。
