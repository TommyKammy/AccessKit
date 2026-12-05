# ADR-030 | Enforcementの結果に、ID・原文・値のないevidenceを付け、結果が決まった後に運用指標を送る

- Status: accepted（DOC-01、2026-12-05 PO決定。根拠: E1-03の単体・性質試験・欠陥注入、E1-04 Gate）
- 経緯: proposed（E1-03、2026-12-04。採否はPO）
- Date: 2026-12-04
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-018（運用指標port、accepted）、ADR-022（最小のerror evidence）、ADR-023（allow以外は同じ404）、ADR-028（Enforcementの合成）、ADR-029（cancelと世代）、contracts/11 §1（`DecisionEvidence`）・§3（`MetricsPort`）、03 §2（最終チェック時点を認可確定点として記録）、04 §4（運用指標）、05 §3（証跡）、12 INV-14、06 S16・S27

## Context

受け入れの基準は次の2つである。

- E03（証跡と例外）: raw本文・tokenを含まない。証跡はcommitとは別である。
- E05（運用指標）: reasonCode別の件数・provider error・stale再試行・Detectorの結果を、原文・ID・属性値なしで出す。送出の失敗は判定に影響しない。

ADR-018（accepted）は、`MetricsPort`をEnforcement層に置くことを決めた。送る件数、ラベルに入れないもの、送出の失敗の扱いも決めている。E1-01・E1-02の`enforceRead`・`enforceWrite`には、次の問題があった。

- **結果に証跡がない:** 結果は、段階・理由コード・`staleRetry`だけである（ADR-028で、配送してよいものと、してはいけないものを分けるため、decisionを入れなかった）。参照ホストのログは、denyとerrorを区別できなかった（E1-01の引継ぎ）。
- **認可確定点がない:** 03 §2は「最終チェック時点を読取の認可確定点として記録」する。E1-02の結果は、どの判定値が確定したかを残さない。
- **指標がない:** allow以外は同じ404になる（ADR-023）。errorや保護のblockは利用者から見えず、運用でも気付けない（S27）。

ホストの監査（05 §3）には、主体・tenant・resourceのIDが要る。ただし、どこまでを監査scopeとするかはホストが決める。ホストは、それらのIDを自分で持っている（planに渡した値）。

## Decision

### 1. 結果のevidence

`enforceRead`・`enforceWrite`のすべての結果に、`evidence`を加える。freezeした値で、ホストのログにそのまま書ける。

- **含めないもの（INV-14）:** 本文、fieldの値、入力、属性値、ホストのcallbackの例外（名前・message・stack）、tenant・principal・resourceのID、action。callbackの例外は`HOST_ERROR`だけになる。
- **IDを含めない理由:** evidenceを、どのログにも安全に出せる形にする。IDと監査scopeは、ホストが自分の値と結び付ける（05 §3「許可された監査scopeのみ」）。

| 項目 | 内容 |
|---|---|
| `operation` | `read`・`write` |
| `outcome` | 結果の`status`（`deliver`・`refused`・`rejected`・`commit_unknown`・`committed`） |
| `stage`・`reasonCode` | 拒否の段階と理由。`commit_unknown`は理由だけ |
| `retry` | 1回の再試行がどこで始まったか（`authorize`：判定のSTALE_CONTEXT、`final_check`：最終チェックの`'stale'`）。`staleRetry`が真のときだけある |
| `decision` | 最後の判定の記録（`DecisionRecord`）。coreのevidenceから、`outcome`、`reasonCode`、`policyRef`、`catalogRef`、`providerVersion`、`principalKind`、`accessEpoch`、`resourceVersion`、`matchedRuleIds`、`ignoredRoleCount`だけを写す。readでは、その試行（再試行の後なら2回目）のもので、loadで拒否した試行にはない。ADR-022の最小のerror evidenceは、そのまま最小のまま写す |
| `protection` | 保護の結果。確定bytesがあれば、`ProtectionEvidence`の写し（`allow`・`redact`）。なければ`blocked`・`error`と理由、profileのidとrevision（profileが`INVALID_PROFILE`なら、偽造の値を写さないためidを入れない） |
| `confirmedBy` | 配送したときだけ。認可を確定した段階（03 §2）。最終チェックがあれば`final_check`、planに最終チェックがなければ`decision`。確定した値は`decision`の`policyRef`・`accessEpoch`・`resourceVersion`である |
| `response` | writeで、commitして応答を求めたときだけ。応答の`outcome`（`deliver`・`withheld`）、拒否の段階と理由、応答の`decision`・`protection`・`confirmedBy` |
| `metricsFailures` | MetricsPortが受け取れなかった件数 |

- **時刻:** 合成は時計を読まない（ADR-029と同じ）。確定（最終チェックの完了）から結果までの間に、ホストのcallbackは走らない。そのため、ホストが結果を受け取った時刻を、認可確定点の時刻として記録できる。
- **commitとは別（E03）:** writeのevidenceの`committed`・`rejected`は、ホストのcommandが報告したものである。`commit_unknown`は、commitしたかどうかが分からないことを示す。evidenceはcommitの証明ではない。operation resultとoutboxはホストのtransactionで扱う（03 §4、05 §3）。

### 2. 運用指標（ADR-018）

`ReadPlan`・`WritePlan`に、任意の`metrics`（`MetricsPort`）を加える。

- **送る時点:** 結果が決まった後に、まとめて送る。実行の途中では送らない。そのため、portが何をしても（signalをabortする、planや行を変える、例外を投げる）、結果は変わらない。終わった実行は、後から何も送らない。
- **失敗:** portの例外は握りつぶし、`metricsFailures`に数える。portが返したpromiseのrejectionは、処理済みにする（unhandled rejectionにしない。件数には入らない）。`metrics`の読み出しが例外を投げた場合と、portでない値は、1件の失敗とし、何も送らない。
- **ラベル:** freezeした新しいobjectを渡す。値は固定のコード（outcome・stage・reasonCode・operation）と、profileのidだけである。tenant IDはラベルにしない（ADR-018の既定）。tenant別に数えたいホストは、tenantごとにportを分ける。

| 名前 | いつ | ラベル |
|---|---|---|
| `authz_decision` | 判定のたびに（再試行の前の判定、writeの応答の判定も含む） | `outcome`、allow以外は`reasonCode` |
| `provider_error` | 判定が`PROVIDER_ERROR`のとき | `reasonCode` |
| `stale_retry` | 1回の再試行が始まったとき | `stage`（`authorize`・`final_check`） |
| `protection_blocked` | 保護が確定bytesを作らなかったとき（blockだけでなく、投影の失敗・上限超過も） | `outcome`（`blocked`・`error`）、`reasonCode`、`profileId`（`INVALID_PROFILE`のときはない） |
| `enforcement_result` | 実行の結果。1回の実行で1件 | `operation`、`outcome`、拒否なら`stage`・`reasonCode`、`commit_unknown`なら`reasonCode` |
| `response_withheld` | writeをcommitしたが、応答を出さなかったとき | `stage`、`reasonCode` |
| `dlp_result` | （このIssueでは送らない。DetectorはD2） | `detectorId`など |

`ABORTED`・`DEADLINE_EXCEEDED`・`commit_unknown`は、`enforcement_result`の`reasonCode`・`outcome`で数える。

### 3. 契約（contracts/11 §3）との差分

contracts/11の`MetricsPort`に、次を加える。

- **名前:** `enforcement_result`と`response_withheld`。§3の5つの名前は、実行全体の結果（abort、期限、`commit_unknown`、応答だけの拒否）を数えられないためである。
- **ラベル:** `operation`と`stage`。

§3の形の（5つの名前だけを受け取る）portは、型の上でそのまま`MetricsPort`に代入できる（methodの引数は双変）。ただし、実行時には2つの名前も届くので、ホストのportは知らない名前を無視するか、数える必要がある。

### このIssueで扱わないこと

- **Detectorの結果（`dlp_result`）:** D2で、`guard`の位置にDetectorを入れるときに送る。
- **監査outboxとoperation result:** I1（03 §4、05 §3）。evidenceは、その材料である。
- **閾値・通知:** ホストの監視基盤で設定する（ADR-018）。

## Alternatives

- **evidenceにcoreの`DecisionEvidence`をそのまま入れる（IDを含む）:** 監査には便利だが、evidenceをログに出すと主体・resourceのIDが出る。どこまで記録するかはホストの監査scopeの判断である。却下（IDはホストが持っている）。
- **判定のたびに、すぐ指標を送る:** portが実行の途中で動く。signalのabortや、planの書き換えで、結果が変わり得る。結果が決まった後にまとめて送る。却下。
- **portの失敗を外に出す（例外、または結果に影響）:** ADR-018「指標の送出失敗は判定に影響させない」に反する。却下。件数だけをevidenceに残す。
- **契約の5つの名前だけで数える（`authz_decision`にabortなどを入れる）:** 判定とは別の事象（abort、期限、commitの不明）が、判定の件数に混ざる。却下。
- **evidenceに時刻を入れる（合成がclockを読む）:** clockのportが要る。ホストが受け取った時刻と、間にホストの処理がない。却下。

## Security invariants

- **INV-14:** evidenceとラベルに、原文・token・属性値・検出断片を含めない。ホストの例外の中身も含めない。tenant・principal・resourceのIDも含めない（ラベルは固定のコードとprofileのidだけ）。
- **INV-01:** 指標の送出は、結果が決まった後である。portの失敗・副作用は、配送・commitを変えない。
- **INV-11:** 認可確定点（最終チェック）の判定値を、evidenceに残す。

脅威は、S16（DLP・監査・エラーに原文やtokenを記録）、S27（設定ミス・上流障害による全面拒否に気付かない）である。

## Compatibility

- **contracts/11:** §1の型は変えない。§3の`MetricsPort`に、名前2つとラベル2つを加える（§3参照）。
- **`@accesskit/enforcement`の公開の追加:**
  - 型: `MetricsPort`、`MetricName`、`MetricLabels`、`DecisionRecord`、`ProtectionRecord`、`RetryStage`、`ConfirmedBy`、`ReadEvidence`、`WriteEvidence`、`ResponseEvidence`
  - 値: `METRIC_NAMES`
  - planの`metrics`
- **ADR-028・ADR-029（proposed）の結果の形の変更:** すべての結果に`evidence`を加えた。既存の項目は変えない。
- **参照ホスト:** ログを、手で組み立てた項目から、`correlationId`・route・`result`・`evidence`に変えた。`createHost`に任意の`metrics`を加えた。

## Verification evidence

E1-03（`docs/measurements/E1-03-evidence-and-metrics.md`）:

- 単体試験（各結果のevidenceと指標、portの失敗の種類）。
- 性質試験（E1-01・E1-02の性質試験に、portの4つの振舞いを加え、evidence・指標とモデルを照合）。
- 実tarballのconsumerと型。
- 参照ホスト（ログ、指標、失敗するport）。
- 欠陥注入。

## Rollback

- **指標:** `metrics`を渡さなければ、何も送らない（ADR-018のno-opと同じ）。
- **evidence:** 結果の既存の項目は変えていない。使わなければ、E1-02と同じである。
