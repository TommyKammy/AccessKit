# ADR-041 | operation receipt と監査outbox（業務更新と同じtransactionで確定し、同じoperationの再送には確定結果を返す）

- Status: accepted（DOC-02、2026-12-16 PO決定）。起案: I1-05、2026-12-05
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-010（ホストoutboxからRetracedへ）、ADR-040（参照ホストの更新transaction）、ADR-023（allow以外は同じ404）、03 §4、04（「保存済みoperation resultで照会可能にし、結果本文は再認可する」）、05 §3、06 S17、contracts/11 §4（`PATCH /v1/tickets/:id`、`GET /v1/operations/:id`）、12 INV-14・INV-15

## Context

I1-05の受入は次の2つである。

- I06（audit event）: 原文を含めない。scopeは作成時に固定する。outboxは業務更新と原子的に書く。
- I07（commit応答の喪失と再送）: 同じoperationを同じ内容で再送したら、確定した結果を返す。内容が違えばconflictにする。

INV-15は、業務更新・operation receipt・監査outboxを同じtransactionでcommitすることを求める。06は、outboxに書けないときの扱いを次のように定める。

- 監査必須の更新は、transactionごとrollbackする。
- 配送の失敗は再送する。commit自体は維持する。

05 §3は、operationの証跡として次を挙げる。operationId、decisionId、commit/denied/failed/unknown、resource version、時刻。

I1-04の更新（ADR-040）には、まだ次がない。

- `operationId`。I1-04では未知のキーとして400にしていた。
- receipt。
- outbox。

そのため、commit_unknown（503）の後、クライアントは結果を照合できない。

## Decision（提案）

### 1. operationとreceipt

- PATCHの本文は`{"operationId","expectedVersion","patch"}`で、3つとも必須。`operationId`は可視ASCIIの1〜256文字で、クライアントが決める。
- 名前空間は(tenant, 主体, `operationId`)。別の主体が同じIDを使っても、別のoperationとして扱う。互いのreceiptは見えない。
- fingerprintは、次の4つを正規化したJSONのSHA-256である。
  - purpose（`ticket.update`）
  - ticketのID
  - `expectedVersion`
  - `patch`（検証前の値。キーの順は問わない）
- receiptは確定したoperationにだけ作る。拒否・却下・rollbackしたoperationには作らない。何も変わっていないので、再送してよい。
- 表`operation_receipts`の列: tenant、主体、operationId、purpose、fingerprint、`status`（`committed`だけ）、resource type・ID・確定後のversion、確定時刻、event ID。
  - 一度だけ挿入する。変更も削除もしない（trigger）。挿入の確認は、(tenant, 主体, operationId)と`event_id`の両方で行う（PR #23のレビュー）。`event_id`の一意制約への`INSERT OR REPLACE`は、`recursive_triggers`が無効な接続では、削除のtriggerを通さずに別のreceiptを消すため。

### 2. 同じoperationの判定（3か所）

1. **判定の前:** 主体のreceiptを読取り接続で探す。
   - fingerprintが違えば409 `operation_conflict`。
   - 同じなら、receiptから答える（§4）。判定もcommitもしない。
   - ticketが後で更新されていても、versionの競合（409）にはしない。
2. **transactionの最初（書込みロックの下）:** 同じ確認をもう一度行う。
   - 同じoperationの2つの実行が並んでも、確定は1回だけになる。先にロックを取った方が確定し、後の方は`duplicate`としてreceiptから答える。
   - `expectedVersion`と読み込んだversionの比較は、この確認の後に、transactionの中で行う（PR #23のレビュー）。別の実行が、この実行のreceiptの確認の後、ticketの読込みの前に同じoperationを確定すると、この実行は新しいversionを読む。それでも409にはせず、receiptから答える。
3. **判定・検証の拒否の後:** transactionの前に、判定（404）か検証（400）で拒否した場合は、答える前にreceiptをもう一度探す（PR #23のレビュー）。
   - 別の実行が、この実行のreceiptの確認の後、ticketの読込みの前に同じoperationを確定し、その変更で、この実行の判定が拒否になる場合がある（例: openの間だけ更新を許すpolicyで、ticketをcloseした）。このとき、transactionの中の確認には届かない。
   - receiptがあれば、§4のとおりreceiptから答える（見え方と内容の確認を含む）。なければ、拒否のとおりに答える。

### 3. 監査event（表`audit_outbox`）

確定する更新は、同じtransactionの中で、receiptとeventを書く（ADR-040の手順7）。どちらかが書けなければ、業務更新ごとrollbackする（commit_unknown、503。実際には何も変わらない）。

eventの形:

```json
{
  "eventId": "<uuid>", "type": "ticket.update", "occurredAt": "<ISO 8601>",
  "scope": { "tenantId": "...", "resourceType": "Ticket", "resourceId": "..." },
  "decision": { "subjectId": "...", "subjectKind": "human", "action": "update",
                "policyRef": { "id": "...", "revision": 1, "digest": "sha256:..." }, "outcome": "allow" },
  "operation": { "operationId": "...", "decisionId": "<uuid>", "status": "committed",
                 "resourceVersion": "2", "changedFields": ["title", "status"] }
}
```

- **decision:** transactionの中で行った認可（ADR-040の手順3）のevidenceから作る。`decisionId`は、ホストがその判定に振るUUIDである。
- **原文なし:** patchの値もfieldの値も入れない。変えたfieldの名前だけを入れる。
- **不変のscope:** eventの内容（scopeを含む）、`event_id`・`tenant_id`・`created_at`は、作成後に変えない（trigger）。削除もしない。
  - 変えてよいのは配送の状態（`attempts`・`delivered_at`）だけで、I1-07で使う。
- **配送:** 配送（at-least-once、eventIdは不変）、監査port、Retracedのmock契約はI1-07で扱う。

### 4. 応答

- 確定した場合: 200 `{"receipt":{...},"item":<封印済みの本文>}`と、itemのversionの`ETag`。
  - itemを出さない場合は、200 `{"receipt":{...}}`だけを返す（I1-04の204を置き換える）。
- receiptから答える場合（再送、`duplicate`）: 確定時のreceiptを返す。itemは今のticketを単体GETと同じく読む（再認可、封印、最終確認）。配送できなければ、itemは返さない。
- receiptの形: `{"operationId","purpose","status","resourceType","resourceId","resourceVersion","committedAt"}`。fingerprint・event ID・decision IDは返さない。
- `GET /v1/operations/:id`: sessionの主体自身のreceiptを、sessionのtenantで返す（200 `{"receipt":{...}}`）。
  - 未知のID、別の主体・tenantのoperationは、同じ本文の404（ADR-023）。
  - 404は「確定していない」ことも意味する。503を受けたクライアントは、同じoperationを再送してよい。
- receiptは、主体がtenantで有効（主体が有効で、membershipも有効）な間だけ見せる。roleを外されても有効なら、receiptは見える（自分の操作の事実）。itemは読取りの認可しだいで返す。
  - receiptから答えるときは、itemを読む前と後の両方で確かめる。後の確認と応答の間に`await`はない（PR #23のレビュー）。itemの読込み・最終確認の間に無効になった主体には、receiptを返さず404にする。
  - 同じ`operationId`で内容が違う場合も、409の前に確かめる（PR #23のレビュー）。無効な主体には404を返す（判定の前と、transactionの中のどちらでreceiptを見つけた場合も）。409は、receiptがあることを伝えるため。
  - 新しく確定した更新に答えるときも、応答の直前に確かめる（PR #23のレビュー）。COMMITの後、応答の最終確認の間に無効になった主体には404を返す。確定は取り消さない。主体が有効に戻れば、receiptはまた見える。
- ログには`operationId`を書かない（INV-14）。

## Alternatives

- **receiptをtransactionの外で書く:** 業務更新とreceiptがずれる（commit済みでreceiptなし）。INV-15に反する。却下。欠陥注入で確かめた。
- **判定の前だけで同じoperationを確かめる:** 2つの実行が並ぶと二重に確定し得る。却下。
- **拒否したoperationもreceiptに残す:** 拒否のたびに書込みtransactionが要る。拒否の記録（deny audit）はホストのpolicyで決める（05 §3）。I1-05では確定だけを記録する。
- **receiptにitemの本文を保存する:** 04は「結果本文は再認可する」とする。本文は保存せず、その都度読む。
- **operationIdをサーバーが生成する:** 応答を失ったクライアントが照合に使えない。contracts/11はクライアントの入力としている。
- **再送にもversionの確認を課す:** ticketが後で更新されると、確定済みのoperationの再送が409になる。I07の「確定結果を返す」に反する。却下。

## Security invariants

INV-15（業務更新・receipt・outboxは同一transaction）、INV-14（ログ・eventに原文・値を出さない。ログにoperationIdを出さない）、INV-11（receiptからの応答でも、itemは今の判定で再認可する）、INV-02（receiptはtenantと主体で分ける）

## Compatibility

- PATCHの本文に`operationId`が必須になる。I1-04の、`operationId`なしの本文は400になる。
- PATCHの応答は`{"receipt":…,"item":…}`になる（I1-04は`{"item":…}`と204）。
- `GET /v1/operations/:id`を加える（`writer`を渡したときだけ）。
- I1-06（ADR-042）: PAPの公開・有効化も、同じ表・同じ規則でreceiptとeventを書く（purposeは`policy.publish`・`policy.activate`）。
- 表`audit_outbox`・`operation_receipts`とtriggerを加える。coreとenforcementの変更はない。
- I1-07（ADR-043）: `audit_outbox`に配送の状態の列（`delivered_ref`・`next_attempt_at`・`lease_until`・`last_error`・`dead_at`）とtriggerを加え、配送する。eventの形と、eventの不変性は変わらない。
- I3-01c（ADR-037）: PostgreSQLでは書込みがDB全体で直列化されないので、§2の2をこう読み替える。receiptの確認は業務の行の`FOR UPDATE`の後に行い、同じ行に来た同じoperationはそのロックで順序が付く。確認どうしに順序がない場合（同じoperation IDが別の行に来た場合）は、receiptの主キーが最終の裁定になる。後の実行は`unique_violation`で全体をrollbackし、commit済みのreceiptから答える。規則（1回だけ確定、同じ内容はreceiptから、違えば`operation_conflict`）は変わらない。

## Verification evidence

I1-05（[記録](../measurements/I1-05-operation-receipt-outbox.md)）。PostgreSQLでの同じ規則はI3-01c（[記録](../measurements/I3-01c-receipts-outbox-pap.md)）。

## Rollback

`writer`を渡さなければ、PATCHとoperationsの経路は出ない。表は、読取りの経路に影響しない。
