# ADR-043 | 監査portとRetraced adapter、ホストのoutbox配送（at-least-once、eventIdは不変、mock契約）

> [ADR-071](ADR-071-preview-export-boundaries.md)（2026-12-22）による変更。初回配布ではRetraced adapterを試験専用に移し、監査イベントと送信先の契約を維持する。

- Status: accepted（DOC-02、2026-12-16 PO決定）。起案: I1-07、2026-12-05
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-010（ホストoutboxからRetracedへ）、ADR-041（監査outbox。eventの形）、ADR-042（PAPのevent）、05 §3、12 INV-14・INV-15、受入I06、I1-09（実結合）
- 追記（I1-09）: 実結合の結果、targetのIDの修飾と、未知の結果の扱い（照合せず同じeventIdで再送、読む側が`fields.eventId`の完全一致でまとめる）をADR-048で提案した

## Context

I1-05・I1-06で、参照ホストは確定した操作の監査eventを、業務の変更と同じtransactionで`audit_outbox`に書くようになった（ADR-041、ADR-042）。まだ配送する物がない。

05 §3は、配送について次を求める。

- at-least-onceで、eventIdは不変。受信側の重複処理は実測する（外部のexactly-onceは保証しない）。
- 未知の結果は照合する。再試行しない失敗はdead letterにして、運用に通知する。
- 監査の障害は、commit済みの業務の変更を変えない。
- scopeは作成時に固定する。原文・token・stackは送らない。
- PDPはRetracedへ直接通信しない。I1はmock契約まで、実結合はI1-09。
- 上流の保守に懸念があれば、監査portの別adapterを候補にする。

Retracedの保守状況（G0-02の残課題）を、I1-07の着手時に確かめた（[記録](../measurements/I1-07-audit-port-retraced-mock.md) §2）。最後のreleaseはv1.13.1（2024-11-06）で、mainへの最後のcommitは2025-08-26である。

## Decision（提案）

### 1. 製品パッケージ`@accesskit/audit`

依存なし。DOM・Nodeの型なし。時計・乱数・timerを使わない（境界の検査の`pure`）。

- **ルート（port）:**
  - `AuditEvent`: ADR-041・ADR-042のeventの形を、閉じた型にした物。
  - `validateAuditEvent(value)`: 列挙したキーだけを許し、文字列は識別子・不透明ID・時刻・digestの決まった構文だけを許す。自由文、値、文書、token、エラーメッセージを入れる場所はない。
    - resource versionは、coreと同じく不透明なtoken（可視ASCIIの1〜256文字）。参照ホストの数字に限らない（PR #25のレビュー）。
    - catalogに由来する値（resource type、action、変えたfieldの名前）は、catalogの識別子（`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`、contracts/catalog.schema.json）をすべて受ける。eventのtypeとホストの権限は、`.`で区切った名前（64文字まで）（PR #25のレビュー）。
    - decisionの出所は、tenantのpolicy（`policyRef`）か、ホストの権限（`authority: "host"`と`permission`）のどちらか1つ。
    - 凍結した複製か、壊れた箇所のpath（キーと添字だけ。未知のキーの名前も返さない）を返す。例外は投げない。
  - `AuditSink`: `deliver(event, { signal })`。1件を送り、結果を分類して返す（`delivered`（任意でbackendのidとhash）／`retry`（理由と任意で`retryAfterMs`）／`rejected`（理由））。sinkは再試行も待機も状態も持たない。
- **サブパス`@accesskit/audit/retraced`（adapter）:**
  - `createRetracedSink({ baseUrl, projectId, token, fetch, crud?, component?, version? })`。fetchはホストが渡す。
  - 1件につき`POST /publisher/v1/project/{projectId}/event`を1回、`Authorization: token=<token>`、`redirect: "error"`で送る。
  - 対象はRetracedのv1.13.1（swagger.jsonのblob `ee54480a…`）。

### 2. Retracedへの対応付け

| Retraced | 値 |
|---|---|
| `action` | eventの`type`（`ticket.update`・`policy.publish`・`policy.activate`） |
| `crud` | decisionの`action`から（create→c、read→r、update→u、delete→d、publish→c、activate→u）。表にない`action`は送らない（`rejected: invalid_event`） |
| `group.id` | tenant（Retracedの閲覧tokenはgroupで分ける） |
| `actor` | `id`と`name`に主体の不透明ID。氏名・メールは送らない |
| `target` | resourceのIDとtype（I1-09: IDは`<tenant>/<type>/<id>`に修飾。ADR-048 §1） |
| `created` | `occurredAt` |
| `is_anonymous` / `is_failure` | `false` / 確定・allow以外なら`true` |
| `fields`（文字列だけ） | eventId、decisionId、operationId、outcome、status、resourceVersion、subjectKind。policyのID・revision・digest（判定に使った物、操作の対象、有効化の前の物）、ホストの権限、変えたfieldの名前（`,`区切り）、policy epoch |
| `component` / `version` | ホストの設定（ラベルだけ） |

`description`・`source_ip`・`external_id`・`metadata`は送らない。Retracedには冪等キーがない（`external_id`は環境の識別子）。受信側は`fields.eventId`で重複を除く。その実測はI1-09で行う。

### 3. 応答の分類

| 応答 | 結果 |
|---|---|
| 200・201 | `delivered`。本文はstreamで64 KiBまで読み、超えたら読むのをやめて閉じる（大きな本文をbufferしない。PR #25のレビュー）。可視ASCIIの`id`・`hash`を持つJSONのときだけ、それをreceiptにする（非ASCIIのIDやhashは書き換えずに捨てる）。streamのない応答はreceiptなし |
| 429 | `retry: rate_limited`（`Retry-After`の秒数。上限は1日。HTTP-dateは時計が要るので使わない） |
| 408・5xx | `retry: unavailable`（`Retry-After`も同じ） |
| 401・403 / 404 | `retry: unauthorized` / `retry: not_found`（eventではなくsinkの設定の問題。直れば届く） |
| 413 / 400・422 / 他の4xx | `rejected: too_large` / `invalid_event` / `client_error` |
| 他（1xx、202、3xxなど） | `retry: unknown_response`（届いたか分からないので、もう一度送る） |
| fetchの例外 | signalの理由が`TimeoutError`なら`timeout`、他の中断なら`aborted`、それ以外は`network` |

結果には、応答の本文、headerの値、エラーメッセージ、tokenを入れない。使わない本文は読まずに閉じる。

### 4. ホストのoutbox配送（`examples/reference-host/src/audit.mjs`）

`openOutboxDelivery(path, { sink, now, random, leaseMs, maxAttempts, baseDelayMs, maxDelayMs, batchSize, deliveryTimeoutMs, log })`の`runOnce({ signal })`。1件ずつ、次の順で処理する。

1. **取得:** 期限の来た1件を、自分の書込みtransactionで取る。`attempts`に1を足し、leaseを付ける。結果を失った取得も1回と数える。
2. **確認:** 保存したeventを`validateAuditEvent`で検査し直す。eventIdとtenantが行と一致しなければ送らず、dead letter（`stored_invalid`）にする。
3. **送信:** `AbortSignal.any([signal, AbortSignal.timeout(deliveryTimeoutMs)])`で送る。sinkの例外や、portの形でない応答は`sink_error`として扱う。
   - sinkがsignalを無視しても、deadlineと停止は効く（PR #25のレビュー）。送信をsignalと競わせ、deadlineが先なら`timeout`の再試行、自分の停止なら戻す。遅れて来たsinkの答え（成功・例外とも）は捨てる。成功を捨てた場合は、at-least-onceの規則どおり、後で同じeventIdで送り直す。
4. **記録:** 次のどれかを、条件付きのUPDATEで書く。
   - `delivered`: `delivered_at`とbackendのid（`delivered_ref`）。未完了であることを条件にする。別のworkerが取り直していても、届いた事実を書く。
   - `retry`: 次の試行の時刻。指数backoffと等分のjitter（`[d/2, d)`）を使い、`Retry-After`より早くしない（どちらも上限は`maxDelayMs`）。
   - `rejected`、または`maxAttempts`回目の`retry`: dead letter（`dead_at`と`last_error`）。運用への通知のログ（`alert: audit_dead_letter`）を出す。
   - 自分の`signal`による中断（停止）: leaseを外して戻す。dead letterにはしない。
   - `retry`とdead letterは、取得したときの`attempts`も条件にする（leaseが切れて別のworkerが取ったら書かない。`claim_lost`）。
5. **失った結果:** 送信の後、記録の前にworkerが止まると、leaseが切れた後に同じeventIdで送り直す。

**表`audit_outbox`に加える列:** `delivered_ref`、`next_attempt_at`、`lease_until`、`last_error`（分類だけ。CHECKで値を限る）、`dead_at`。

**index:** 未完了の行だけの部分index `audit_outbox_pending (created_at, event_id) WHERE delivered_at IS NULL AND dead_at IS NULL`。取得は書込みロックの下で行うので、増え続ける配送済みの履歴を走査しない（PR #25のレビュー）。

**trigger・CHECK:**
- 配送済みとdead letterの行は変えない。
- `attempts`は減らない。
- 配送済みとdead letterの両方にはならない。

**ログ:** event ID・結果・分類・試行回数・次の試行だけを出す。operationId、eventの中身、応答、メッセージ、tokenは出さない（INV-14）。

**commitとの関係:** 業務の変更・receipt・eventは確定済みで、配送はその後に配送の状態の列だけを変える。配送の失敗はcommitを変えない（05 §3）。

### RV-06で改めたこと（DOC-17 R-08、2026-12-20）

独立レビューのP2の直し（[RV-06の記録](../measurements/RV-06-audit-delivery.md)）。

- `createRetracedSink`は、既定で`https://`のbase URLだけを受け付ける。平文の`http://`は、ホストが`allowHttp: true`を渡したときだけ（手元の試験用のbackend）。前は既定で`http://`も受け付けていた。
- `deliver`は入口で`validateAuditEvent`を呼び、監査イベントでなければ要求を出さずに`rejected / invalid_event`にする。送るのは検査が作った写し。outboxを通らずにsinkを直接呼ぶホストも、確かめたイベントだけを送る。
- `AuditSink`のportと応答の分類は変えていない。`RetracedSinkOptions`に任意の`allowHttp`を足した。

## Alternatives

- **adapterをホストに置く（製品パッケージにしない）:** 第二fixture（I1-08）や他のホストが同じ対応付けを書き直すことになる。portと契約試験を製品の境界（package:check、boundaries）に入れるため、パッケージにした。
- **Retracedのbulk endpointを使う:** 1回の失敗で複数件の扱いが分かれ、結果の分類が複雑になる。件数が問題になってから検討する（引継ぎ）。
- **Retracedの公式SDK（`@retracedhq/retraced`）を使う:** 依存が加わる。送信の中身・redirect・timeout・エラーの扱いを、こちらで決められなくなる。fetchを渡す形にした。
- **adapterの中で再試行する:** 再試行の状態（回数、次の時刻、dead letter）はoutboxの行にあるので、ホストが持つ。sinkは分類だけを返す。
- **401・404をdead letterにする:** tokenの失効やprojectの設定ミスで、全eventがdead letterになる。設定が直れば届くので、`maxAttempts`まで再試行する。
- **`external_id`にeventIdを入れる:** swaggerでは環境の識別子である。`fields`に入れた。
- **別の監査backendのadapter:** 保守の懸念（§Context）は記録した。採否はI1-09の実結合で決める。portはRetracedに依存しない。

## Security invariants

- INV-14: eventは閉じた形で、値・文書・tokenを入れる場所がない。結果とログに、応答・メッセージ・token・operationIdを出さない。
- INV-15: 配送は、確定済みのeventの配送の状態だけを変える。
- 05 §3: scopeは作成時に固定する。送信の前に、行のtenantとeventIdで照合する。eventの中身はtriggerで変えられない。

## Compatibility

- 新しい製品パッケージ`@accesskit/audit`（private、依存なし）。core・provider-casl・protector-json・enforcementは変えない。
- `audit_outbox`に列とtriggerを加える（ADR-041 §3の「配送の状態」）。既存の列と挿入は変わらない。
- 参照ホストのHTTPの経路は変わらない。配送はホストのアプリが`runOnce`を呼ぶ（間隔はホストが決める）。
- I3-01c（ADR-037）: PostgreSQLでは、取得を1つのUPDATE（`FOR UPDATE SKIP LOCKED`の副問合せ）にし、leaseはDBの時計で付ける。複数のworkerが同時に取得しても、各eventは1回だけ取得される。記録の条件（配送済みは未完了だけ、他は取得時のattemptsも）と、triggerによる不変性は同じ。

## Verification evidence

I1-07（[記録](../measurements/I1-07-audit-port-retraced-mock.md)）。mockのRetracedに対する契約試験と、実SQLiteでの配送の試験。実Retracedとの結合はI1-09。PostgreSQLでの複数workerの取得とleaseはI3-01c（[記録](../measurements/I3-01c-receipts-outbox-pap.md)）。

## Rollback

配送を呼ばなければ、eventは`audit_outbox`に残る（I1-05・I1-06と同じ）。パッケージはホストからしか使っていない。
