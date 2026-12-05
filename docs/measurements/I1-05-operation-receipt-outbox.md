# I1-05 | operation receipt / outbox（原子的更新・再送と結果）

- 実施日: 2026-12-05 JST
- ブランチ: `i1/05-operation-receipt`（main `fe09bcf`の上）
- 受入:
  - I06（audit event: 原文なし、不変scope、outbox原子性）
  - I07（commit応答の喪失と再送: 同じoperationを同じ内容で送れば確定結果、違う内容ならconflict）
- 関係: INV-15（業務更新・operation receipt・監査outboxは同一transactionでcommit）、06 S17
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite 3.54.1）、pnpm 12.23.0、TypeScript 6.0.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/src/db.mjs` | 表`audit_outbox`・`operation_receipts`とtrigger（一度だけ挿入、削除しない。eventの内容・scope・ID・時刻を変えない。receiptを変えない）。読取り接続に`findReceipt` |
| `src/write.mjs` | transactionの最初に同じoperationのreceiptを確かめる（`duplicate`・`operation_conflict`）。確定する更新では、同じtransactionでeventとreceiptを書く。`auditEventOf`（判定のevidenceとoperationから作る。値は入れない）。認可のcallbackは、allowのときevidenceを返す |
| `src/host.mjs` | 本文の`operationId`を必須にした。fingerprint（正規化したJSONのSHA-256）。判定の前にreceiptを探す。receiptからの応答（`answerFromReceipt`）。`GET /v1/operations/:id`。応答を`{"receipt":…,"item":…}`にした（itemを出さないときはreceiptだけ。I1-04の204を置き換え） |
| `test/operation.test.mjs`（新規、18件。うち5件はPR #23のレビューで追加） | §3、§5 |
| `test/write.test.mjs` | PATCHの本文に`operationId`を付ける（付いていない物には新しいIDを付ける）。本文の検査の各場合に`operationId`を入れ、`operationId`の検査を加えた。成功の応答とitemを出さない応答を、receipt付きの形に合わせた |
| ADR | ADR-041（proposed）を追加。ADR-040・ADR-010・READMEを更新した |

coreとenforcementのコードは変えていない。新しい依存はない。

## 2. 仕様（ADR-041）

- **operation:**
  - `operationId`は可視ASCIIの1〜256文字で、クライアントが決める。名前空間は(tenant, 主体)。
  - fingerprintは、purpose（`ticket.update`）、ticketのID、`expectedVersion`、`patch`（検証前の値、キーの順は問わない）から作る。
- **receipt:** 確定したoperationにだけ作る。列は次のとおり。
  - tenant、主体、operationId、purpose、fingerprint、`committed`
  - resource type・ID・確定後のversion
  - 確定時刻、event ID
- **同じoperationの判定:** 判定の前（読取り接続）と、transactionの最初（書込みロックの下）の2か所で行う。PR #23のレビューで、判定・検証の拒否の後にも行うようにした（§5 指摘6）。
  - 同じ内容なら、receiptから答える。何も変えない。
  - 違う内容なら409 `operation_conflict`。
- **event:** `{eventId, type, occurredAt, scope{tenantId, resourceType, resourceId}, decision{subjectId, subjectKind, action, policyRef{id, revision, digest}, outcome}, operation{operationId, decisionId, status, resourceVersion, changedFields}}`。
  - `decision`は、transactionの中の認可のevidenceから作る。
  - patchやfieldの値は入れない。
- **原子性:** eventかreceiptが書けなければ、業務更新ごとrollbackする（503、commit_unknown）。
- **応答:**
  - 200 `{"receipt":…,"item":…}`（itemのversionを`ETag`にする）。itemを出さないときは`{"receipt":…}`だけ。
  - receiptから答えるときのitemは、今のticketを単体GETと同じく読む。
- **`GET /v1/operations/:id`:** 主体自身のreceiptを返す。それ以外は同じ404。receiptは、主体とmembershipが有効な間だけ見せる。

## 3. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 316 tests / pass 316 / fail 0（I1-04の303件に13件を加えた）。PR #23のレビューの修正の後は321 tests / pass 321（§5） |
| `node --test examples/reference-host/test/` | 81件pass |
| `node --test examples/reference-host/test/operation.test.mjs examples/reference-host/test/write.test.mjs`（5回続けて） | 5回ともfail 0 |
| `pnpm run package:check` | ok（exit 0）。パッケージの内容は変えていない |

`pnpm run bench`は実行していない。core・enforcementのコードは変えていないため。

| 試験 | 内容 |
|---|---|
| I06: eventとreceipt | 確定した更新1回で、receipt 1件とevent 1件ができる。receiptの`event_id`とeventのIDが一致する。<br>・eventは§2の形と完全に一致する。`policyRef`は有効なpolicyのもの、`changedFields`は`["title","status"]`。<br>・eventの本文に、patchの値（title・status）、noteの値、元のstatus、所有者のIDを含まない。<br>・別tenantの同じIDのticketには、何も書かない。ログに`operationId`はない |
| I06: 1件ずつ | 2人の主体の更新10回で、receipt 10件・event 10件、versionは2〜11。eventの`operationId`・`resourceVersion`・`subjectId`は対応するreceiptと一致する。<br>・拒否（grantなし）、versionの競合、業務規則、許されないfieldでは、何も書かない |
| I06: 不変 | event本文のscopeの書換え、`tenant_id`・`created_at`・`event_id`の変更、削除、`INSERT OR REPLACE`、JSONでない本文: triggerかCHECKが拒否する。<br>・receiptの変更・削除・置換も拒否する。<br>・配送の状態（`attempts`・`delivered_at`）は変えられる |
| INV-15: 原子性 | 試験用のtriggerで、`audit_outbox`へのINSERTを失敗させる（`operation_receipts`の場合も同じく試す）。<br>・PATCHは503（commit_unknown）。ticketは元のまま、receiptもeventもない。<br>・`GET /v1/operations/:id`は404。triggerを外して同じoperationを送ると、1回だけ確定する |
| I07: 応答の喪失 | 確定の後、ホストが答える前に失敗する（503）。<br>・`GET /v1/operations/:id`は確定したreceipt（version 2）を返す。<br>・同じ本文の再送は、同じreceiptと今のitem（`ETag "2"`）を返し、ログは`replayed`だけ。<br>・本文とpatchのキーの順を変えた再送も、同じreceiptを返す。<br>・ticketのversionは2、receiptとeventは1件ずつ |
| I07: conflict | 同じ`operationId`で、patchの値が違う、fieldが違う、`expectedVersion`が違う、別のticket: どれも409 `operation_conflict`（`code`・`correlationId`だけ）。何も変わらない |
| I07: ticketが後で変わった | 確定の後、別の主体がticketを更新する。元のoperationの再送は、versionの競合ではなく、確定時のreceipt（version 2）を返す。itemは今の状態（closed、`ETag "3"`） |
| I07: 並んだ実行 | 同じoperationが、このtransactionの直前に確定する（競合に勝つ）。このtransactionは`duplicate`で、receiptから答える（200、version 2）。確定は1回だけ。<br>・同じ本文の2つのPATCHを同時に送ると、どちらも200で同じreceipt、確定は1回 |
| 名前空間 | u-agentの`op-shared-name`は、u-admin・別tenantの主体からは404。u-adminが同じIDを使うと、別のoperationとして確定する。どちらも自分のreceiptだけが見える。未知のIDは同じ本文の404 |
| receiptを見せる範囲 | roleを外す（membershipは有効）: 再送はreceiptだけ（itemと`ETag`なし）、`GET`は200。membershipを無効にする: どちらも404。戻すと再び200 |
| 再起動 | 新しい読取り接続・書込み接続・ホストを同じDBで作る。`GET /v1/operations/:id`と再送は、元のreceiptを返す。確定は1回 |
| 確定しないoperation | 拒否されたoperationは404で、receiptがない。transactionの例外で一度失敗したoperationは`GET`で404、再送で確定する |
| 経路 | 認証が先（401）。`POST`は405 `Allow: GET`。空白を含むID、`%ZZ`、空、2階層は404。writerがないホストでは`/v1/operations/…`は404 |

## 4. 試験が欠陥を検出すること

参照ホストに、17通りの欠陥を1つずつ入れて`node --test examples/reference-host/test/`を実行した。**結果: 17通りすべてで試験が失敗した。**

| 区分 | 欠陥 |
|---|---|
| 同じoperation | transactionの中の確認を外す。判定の前の確認を外す。transactionの`duplicate`をreceiptから答えない。receiptからの応答でfingerprintを比べない |
| fingerprint | `expectedVersion`を除く。ticketを除く。正規化しない（`JSON.stringify`のまま） |
| 原子性・event | eventを書かない。receiptをCOMMITの後に書く。eventにpatchの値を入れる |
| 見せる範囲 | 再送でmembershipの有効を確かめない。`GET`でmembershipの有効を確かめない。読取りでreceiptの主体を確かめない |
| DB | eventの内容を変えられる。eventのJSONだけを変えられる（列の比較から`event`を除く）。receiptを変えられる。eventを削除できる |

**最初の実行で残った3通り:** どれも欠陥の入れ方の誤りだった（試験の不足ではない）。

- eventに値を入れる欠陥（2通り）: `auditEventOf`が受け取らない引数を渡していて、eventは変わっていなかった。値を実際にeventに入れる形で入れ直すと、検出した。
- eventの内容を変えられる欠陥: triggerの名前だけを変え、本体を残していた。本体を無効にする形で入れ直すと、検出した。

**等価で試していない1通り:** receiptからの応答でpurposeを比べる部分。purposeは`ticket.update`の1つだけなので、fingerprintの比較と同じ結果になる。

**試験の補強:** fingerprintを正規化しない欠陥を検出するため、キーの順を変えた再送の試験で、patchのキーを2つにした（初めは1つで、本文のキーの順だけが違っていた）。

## 5. PR #23のレビューの修正

**指摘1（P2）: 並んだ再送が409になる。** 2つのprocessが同じoperationを処理する場面を考える。先の実行が、後の実行のreceiptの確認（まだない）の後、ticketの読込みの前に確定すると、後の実行は新しいversionを読む。ホストのcommitの関数が`expectedVersion`の違いで409を返すので、transactionの中のreceiptの確認まで届かない。

- **修正:** `expectedVersion`の比較を、transactionの中のreceiptの確認（手順0）の後に移した。同じoperationなら`duplicate`でreceiptから答え、違うoperationだけが`conflict`（409）になる。
- **試験:** 負ける側の読込みの直前に、勝つ側（同じ本文のPATCH）を確定させる。どちらも200で同じreceipt、確定は1回。別のoperationで古い`expectedVersion`を送ると、409のまま。

**指摘2（P2）: 別のoperationの鍵と同じ`event_id`の置換挿入で、receiptが消える。** `recursive_triggers`が無効な接続では、`event_id`の一意制約による`INSERT OR REPLACE`の削除で、削除のtriggerが動かない。

- **修正:** receiptの一度だけ挿入するtriggerで、`event_id`の重複も拒否する。
- **試験:** 素の接続（`recursive_triggers`は無効）で、別の`operation_id`・同じ`event_id`の`INSERT OR REPLACE`を拒否し、元のreceiptが残ることを確かめる。

どちらの試験も、修正の前に失敗し、修正の後に通ることを確かめた。

**結果:** `pnpm test`は317 tests、pass 317。

**指摘3（P1）: itemを読む間に無効になった主体に、receiptを返す。** receiptから答えるとき、主体とmembershipの有効をitemの読込み（`await`）の前にだけ確かめていた。読込み・最終確認の間に無効になると、itemは出さないが、receiptは200で返していた。

- **修正:** 有効の確認（`receiptVisible`、directoryの今の状態）を、itemを読んだ後にもう一度行い、応答との間に`await`を置かない。無効なら`replay_refused`で404。`GET /v1/operations/:id`も同じ確認を使う。
- **試験:** 再送のitemの読込みの間に、membershipを無効にする場合と、主体を無効にする場合。どちらも404で、ログは`replay_refused`。有効に戻すと、receiptとitemを返す。この試験も修正の前に失敗した。

**結果:** `pnpm test`は318 tests、pass 318。

**指摘4（P2）: 新しく確定した更新の応答で、receiptの見え方を確かめていない。** 確定した直後の応答は、主体とmembershipの有効を確かめずにreceiptを返していた。COMMITの後、応答の最終確認（`await`）の間に無効になった主体にも、receiptを200で返していた。

- **修正:** 確定の応答の直前に、同じ確認（`receiptVisible`）を行う。応答との間に`await`はない。無効なら404で、ログは`committed`と`receipt_withheld`。確定は取り消さない。
- **試験:** COMMITの直後にmembershipを無効にする場合と、主体を無効にする場合。どちらも404で、ticketのversionとreceiptは確定している。無効な間は`GET /v1/operations/:id`も404で、有効に戻すと200。この試験も修正の前に失敗した（`fail 1 / pass 15`）。

**結果:** `pnpm test`は319 tests、pass 319。

**指摘5（P1）: 無効になった主体に、同じ`operationId`の別の内容で409を返す。** 判定の前のreceiptの確認は、fingerprintを比べてから、主体とmembershipの有効を確かめていた。無効になった主体のsessionは認証を通るので、内容を変えて再送すると409になり、receiptがあることが分かった。同じ内容の再送と`GET /v1/operations/:id`は404である。transactionの中の確認（epochの確認より前）で見つけた場合も、同じく409だった。

- **修正:** receiptから答える処理は、有効の確認（`receiptVisible`）を内容の比較より前に行う。transactionの中で`operation_conflict`になった場合も、409の前に同じ確認をする。どちらも、無効なら404。
- **試験:** membershipを無効にする場合と、主体を無効にする場合。判定の前に見つけたreceiptに別の内容で再送すると404（ログは`replay_refused`）。transactionの直前に別の内容で同じoperationを確定させ、主体を無効にすると404（ログは`rejected`と`operation_conflict`）。有効に戻すと409。修正の前に、判定の前の場合が失敗し、それを直した後も、transactionの中の場合が失敗することを確かめた。

**結果:** `pnpm test`は320 tests、pass 320。

**指摘6（P2）: 並んだ再送で、先の実行の変更により後の実行の判定が拒否になると、404になる。** 先の実行が、後の実行のreceiptの確認の後、ticketの読込みの前に同じoperationを確定する。その変更で後の実行の判定が拒否になると（例: openの間だけ更新を許すpolicyで、ticketをcloseした）、enforcementは判定の段階で拒否を返す。transactionに入らないので、その中のreceiptの確認（指摘1の修正）にも届かず、404を返していた。すぐに再送すれば200になる。

- **修正:** 判定（404）か検証（400）で拒否したときは、答える前にreceiptをもう一度探す。あれば、receiptから答える（見え方と内容の確認を含む）。500・503の拒否はそのまま返す。
- **試験:** `agent-update`に`status = open`の条件を加えたpolicyのホストで、後の実行のticketの読込みの直前に、先の実行が同じoperationでticketをcloseする。後の実行は200で、先の実行と同じreceipt（ログは`replayed`）。closeしたticketへの別のoperationは404のまま。この試験も修正の前に失敗した（後の実行が404）。

**結果:** `pnpm test`は321 tests、pass 321。

## 6. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | outboxからの配送（at-least-once、eventIdは不変、`attempts`・`delivered_at`、再送の間隔、dead letter）、監査port、Retracedのmock契約 | I1-07 |
| 2 | 拒否・失敗（denied/failed）の監査をホストのpolicyで決める。I1-05は確定（committed）だけを記録する | I1-07・I1-08 |
| 3 | receiptの保管期間と掃除。今は削除しない（triggerで禁止） | 運用要件が決まったとき |
| 4 | 更新の`duplicate`・`operation_conflict`・`replayed`を運用指標に出す（今はログだけ） | I1-08（Gate）までに |
| 5 | PostgreSQLでのreceiptの一意性（一意制約と行ロック）とoutbox | I3-01 |
| 6 | PAPの公開（I1-06）でも、公開の操作にreceiptとeventを同じ形で付ける | I1-06 |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 7. 依存差分

外部依存の追加はなく、lockfileの差分もない。

## 8. 安全上の残余リスク・未検証

- **receiptの存在:** receiptは主体自身にだけ見せる。ただし、自分のoperation IDが確定済みかどうかは分かる（自分の操作なので問題にしない）。
- **roleを外された主体:** membershipが有効な間は、自分のreceiptが見える（ticketのIDと確定したversion）。itemは読取りの認可しだいで返す。
- **fingerprintは検証前の内容:** 解析したJSONの値で比べる。キーの順、空白、エスケープ・数値の表記の違い（`"\u0041"`と`"A"`、`1.0`と`1`）は同じ内容になる。検証で拒否される内容（未知のfield等）も、確定しないのでreceiptは作らない。
- **deny auditなし:** 拒否された更新はoutboxに残らない（ログと運用指標の対象）。
- **配送は未実装:** eventはoutboxに残るだけで、まだどこにも送らない（I1-07）。
- **時刻:** `committedAt`・`occurredAt`はホストの時計（`now`）。単調性は保証しない。
- **ADR-041はproposed:** 採否はPOが決める。
