# ADR-057 | 監査outboxの配送を製品APIに上げる（ADR-055のP3）

> [ADR-071](ADR-071-preview-export-boundaries.md)（2026-12-22）による変更。初回配布ではRetraced adapterを試験専用に移し、監査イベントと送信先の契約を維持する。

- Status: accepted（DOC-05、2026-12-16 PO決定。提案どおり: P3はoutboxの配送だけ、置き場所は新しいパッケージ`@accesskit/audit-kysely`、送信の期限は案A（パッケージが作る）。sinkの答えの正規化は後で決める）。起案: DOC-05、2026-12-16
- Date: 2026-12-16
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-055（PostgreSQLの参照実装を製品APIに上げる範囲と順。P3）、ADR-041（operation receiptと監査outbox）、ADR-043（監査portとRetraced adapter、ホストのoutbox配送）、ADR-010（ホストoutboxからRetracedへ）、ADR-048（Retracedとの実結合。proposed）、ADR-002（純粋coreとadapter）、12 INV-14・INV-15

## Context

ADR-055は、P1（cursorの共有store、I3-04a）とP2（一覧の1ページと判定の後の確認、I3-04b）を製品APIに上げた。P3の候補は「receiptとoutbox、観測の集計」で、P1・P2の後にPOが決めることにしていた（ADR-055 §4）。

P1・P2の後に、3つの候補をADR-055 §1の条件に照らした。

| 候補 | ホストへの依存 | §1の条件 |
|---|---|---|
| outboxの配送（`pg-outbox.mjs`、152行。試験は`outbox.pg.mjs`の8件） | 表`audit_outbox`の形はADR-041のもの。ホストに依存するのは、表の名前とtenantsへの外部キーだけ。配送先は`@accesskit/audit`の`AuditSink` port | 満たせる。P1のcursorと同じく、表を作る文と起動時の検査を製品が持てる |
| receipt（`operation_receipts`） | 守るべきもの（同じoperationかを3か所で確かめる順、書込みロックの下の確認、ADR-041 §2）は、ホストに残す更新transaction（ADR-055 §4）の中にある | 表の挿入と検索だけは上げられるが、守るべき順はホストに残る |
| 観測の集計（`observation.mjs`、251行） | なし（純粋な関数） | 満たせる。ただし使うのはshadowの段階だけで、shadowの経路（`pg-shadow.mjs`）は試験側に残っている（ADR-055 §4） |

outboxの配送には、ホストが写すと誤りやすい性質がまとまっている（I3-01c）。

- **取得:** 1文で、最も古い期限の来たeventを`for update skip locked`でロックし、試行回数を足してleaseを付ける。複数のworkerが同時に取得しても、同じeventを2つが持つことはない。
- **時刻:** leaseと次の試行の時刻は、DBの時計（`clock_timestamp()`）で決める。workerの時計がずれていても、eventを奪ったり持ち続けたりできない。
- **印の条件:**
  - 配送済みの印は、eventが未完了であることだけを条件にする。
  - やり直し・dead letter・返却の印は、取得時の試行回数も条件にする。leaseが切れて別のworkerが取り直していれば、古い取得は何も変えられない（`claim_lost`）。
- **送る前:** 保存したeventを`validateAuditEvent`で検査し、行のevent IDとtenantと照合する。違えば送らずにdead letterにする（`stored_invalid`）。
- **sinkの扱い:**
  - portの呼び方（`deliver(event, { signal })`）で呼び、送信を期限と競わせる。signalを無視するsinkも、取得を握り続けられない（PR #41のレビュー）。
  - portの形にない答えは、やり直せる`sink_error`にする。すぐにdead letterにはしない（ADR-043 §4）。
- **表の規則（trigger）:**
  - eventとそのscopeは変わらない。
  - 配送済み・dead letterのeventは、それで終わり（final）。
  - 試行回数は減らない。
  - 削除しない。

一方、これらを確かめる網は参照実装に届いていない。
- 割込みの試験（I3-03a）と、欠陥注入の一覧（`scripts/faults/`）は、outboxを扱っていない。
- I3-01cの欠陥注入15件は、その場限りのscriptで行い、一覧として残っていない。

## Decision（提案）

### 1. P3はoutboxの配送だけにする

- outboxの書込みと配送を、製品APIに上げる（§3）。
- receiptは、更新transactionと一緒に上げる。見直す時は、ADR-055 §4の更新transactionと同じにする（あるホストの更新がこの形に従い、ロックの部分を関数の契約で書けるようになったとき）。
- 観測の集計は、shadow・比較と一緒に上げる。見直す時は、最初の既存業務ホストへの適用の後にする（ADR-055 §4）。

### 2. 置き場所は新しいパッケージ`@accesskit/audit-kysely`

ADR-055 §2で、outboxを上げるときに改めて決めるとしていた。

- **peer:** `kysely`と`@accesskit/audit`だけ。`@accesskit/core`には依存しない（eventの形と検査は`@accesskit/audit`にある）。
- **`@accesskit/plan-kysely`のsubpathにしない理由:**
  - plan-kyselyの範囲は、一覧のplanとcursorである（ADR-037・ADR-039）。
  - peerに`@accesskit/audit`が加わる。plan adapterだけを使うホストにも、そのpeerが要るようになる。
- **`@accesskit/audit`のsubpathにしない理由:** `@accesskit/audit`は依存なしと決めている（ADR-043 §1）。Kyselyのpeerを足すと、それが崩れる。
- **境界の検査（`check:boundaries`）:** pure packageとして登録する。許す依存は`@accesskit/audit`と`kysely`、`lib`はKyselyの型のために`dom`（plan-kyselyと同じ）。
- **配布の検査（`package:check`）:** entryと束を登録し、neutral platformで束ねられることを確かめる。

### 3. 製品API

| 関数 | 意味 |
|---|---|
| `outboxTableStatements({ table = 'audit_outbox', tenantsTable })` | 表、未完了の行の部分index、表の規則のtrigger（関数とtrigger）を作る文を返す。実行するのは表の所有者（ホストのmigration）。`tenantsTable`を渡したときだけ外部キーを付ける。名前は検査し、引用する |
| `outboxGrantStatements({ table, writer, worker })` | 権限の文を返す。書く側のroleはINSERTだけ。配送のroleは、SELECTと配送の状態の列のUPDATEだけ（列ごと）。eventの変更・削除の権限はどちらにも与えない |
| `checkOutboxTable(db, { table, schema })` | 起動時の検査。列とその型、表の規則のtriggerがあって有効なこと |
| `enqueueAuditEvent(t, event, { table })` | 業務の更新と同じtransaction `t`の中で、eventを検査して1文で挿入する（INV-15）。検査に通らないeventは、問い合わせる前に`TypeError`にする（ホストのtransactionはrollbackする） |
| `claimNext`、`markDelivered`、`markRetry`、`markDead`、`release` | `pg-outbox.mjs`と同じ文と意味。表の名前を選択肢で受け取る |
| `deliverOnce(db, { sink, leaseMs, maxAttempts, delayMs, deliveryTimeoutMs, signal, table })` | 1件を取得し、送り、印を付ける。結果は`delivered`・`delivered_already_final`・`retry`・`released`・`dead_letter`・`claim_lost`（`pg-outbox.mjs`と同じ） |

- **ホストに残すもの:**
  - やり直しの間隔（backoffとjitter。乱数はホストのもの）。`delayMs`として渡す。
  - 配送のloopとその間隔、metrics。
  - receipt。
  - sinkの選択（`@accesskit/audit/retraced`など）。
- **RLS:** 表にtenant policyは付けない。配送のroleは全tenantのeventを読む保守のroleで、書く側のroleにはSELECTを与えない（§3の権限）。tenantの分離は、eventの`scope`と行のtenantの照合（送る前の検査）で保つ。

### 4. 送信の期限（PO決定: 案A）

送信の期限は、今は配送の関数が`AbortSignal.timeout(deliveryTimeoutMs)`で作っている。製品のpure packageの規則（ADR-002、`check:boundaries`）は、時計と乱数を禁じている。`AbortSignal.timeout`は時計を読まないが、timerである。

| 案 | 内容 | 得るもの | 失うもの |
|---|---|---|---|
| **A（推奨）** | パッケージが`deliveryTimeoutMs`から期限を作る。`check:boundaries`に、`AbortSignal.timeout`だけを1つのファイルに許す例外を足す（P1の`secureRandomIn`と同じ形） | `leaseMs > deliveryTimeoutMs`をパッケージが強制できる（SQLiteのホストと同じ）。leaseが送信より短いと、送信中に取り直され、同じevent IDで2回送られる（I3-01c §9） | pure packageの規則に、timerの例外が1つ増える |
| B | ホストが、期限を含むsignalを渡す | パッケージは時計もtimerも持たない | leaseと期限の関係を、パッケージが確かめられない。ホストの`signal`（取消し）と期限を分けて受け取る必要がある（取消しは`released`、期限は`retry`で、意味が違う） |

どちらの案でも、2回送られても安全は崩れない（受け手がevent IDで重複を除く、ADR-043）。違いは、重複送信を設計で防ぐか、ホストの設定に任せるかである。

### 5. 試験と欠陥注入（受入）

ADR-055 §5と同じにする。

- `outbox.pg.mjs`の8件を、製品APIの上で同じに通す。対象は、同時の取得、ロック中のeventを飛ばすこと、lease、返却、配送1回分、Retracedのsink、portの形にない答え、表の規則である。
- DBなしの単体試験を足す。対象は、文の形、名前の検査、引数の検査、sinkの答えの読み方、期限との競争である。
- 欠陥注入の一覧を新しく作る（I3-04c）。I3-01c §6の15件の性質を含め、merge前にすべて検出されることを確かめる。
- `package:check`で、neutral platformで束ねられること、束に入るmodule、consumerの型検査を確かめる。

### 6. 試験側の参照実装

- `pg-outbox.mjs`を消し、試験は製品APIをimportする。
- 参照のschema（`pg-host.mjs`）のoutboxの表・index・trigger・権限は、§3の文で作る。
  - 今の参照のschemaは、返答に使うroleにoutboxのSELECTも与えている。§3の権限ではINSERTだけになる。receiptからの外部キーの確認は、PostgreSQLが参照先の表の所有者の権限で行うので、SELECTの権限は要らない見込みである。I3-04cで実PostgreSQLで確かめる。
- 参照ホストの更新transaction（`updateTicket`）は、`enqueueAuditEvent`でeventを書く。receiptの挿入は、今のまま試験側に置く。
- SQLiteの参照ホスト（`examples/reference-host`）は変えない。

### RV-06で改めたこと（DOC-17 R-09、2026-12-20）

独立レビューのP2の直し（[RV-06の記録](../measurements/RV-06-audit-delivery.md)）。`deliverOnce`は、ホストのsignalが既に終わっていれば、claimせず（クエリを送らず）、sinkも呼ばずにundefinedを返す。claimの間に終わったら、sinkを呼ばずにclaimを返す（`released`、理由`aborted`）。前は中止済みでもclaimし（`attempts + 1`）、sinkを呼んでいた。表、文、結果の集合は変えていない。

## Alternatives

- **P3を行わない（outboxを試験側に残す）:** ホストは写して直すことになる。写しには、割込みの試験も欠陥注入も届かない。
- **receiptも一緒に上げる:** 表の挿入と検索だけを上げても、守るべき順（ADR-041 §2の3か所）はホストの更新transactionに残る。製品APIが守っているように見えて、守っていない。
- **観測の集計を先に上げる:** 依存はないが、使うのはshadowの段階だけで、shadowの経路は試験側にある。使う側がない。
- **`@accesskit/plan-kysely/outbox`にする:** §2のとおり、範囲とpeerが合わない。
- **sinkの答えを正規化する処理を`@accesskit/audit`に置く:** SQLiteの参照ホストとPostgreSQLの参照実装に、少しずつ違う形で2つある（Retry-Afterがないときの待ち時間の既定など）。1か所にできるが、`@accesskit/audit`の公開APIが増える（ADR-043の改訂）。outboxの本体とは別のdeltaにする（POに決めてほしいこと4）。

## Security invariants

- **INV-15:** 業務の更新・receipt・監査eventは、同じtransactionでcommitする。
  - `enqueueAuditEvent`は、ホストが渡したtransactionの中でだけ書く。
  - 不正なeventは問い合わせる前に拒否し、ホストのtransactionをrollbackさせる。
- **INV-14:** 監査eventに値を含めない。
  - 書く前と送る前の2回、`validateAuditEvent`で検査する。
  - 印に残す理由（`last_error`）は、portの理由のコードだけにする。
- **at-least-onceと不変のevent ID（ADR-043）:** 配送の結果が分からなければ、同じevent IDで送り直す。受け手が重複を除く。
- **tenantの分離:** 送る前に、eventの`scope`と行のtenantを照合する。書く側のroleは他のtenantのeventを読めない（SELECTなし）。

## Compatibility

- 新しいパッケージ`@accesskit/audit-kysely`（0.0.0でprivate）。既存のパッケージの公開APIは変えない。
- 試験側の参照実装は、移した部分を製品APIのimportに置き換える。
- SQLiteの参照ホストは変えない。

## Verification evidence

[I3-04cの記録](../measurements/I3-04c-outbox.md): `@accesskit/audit-kysely`に上げた。`outbox.pg.mjs`の8件が製品APIの上で同じに通り、I3-04cの3件（起動時の検査、書込み、表の規則）を足した。DBなしの試験13件。欠陥注入27件中27件を検出（I3-01c §6のO1〜O5を含む）。§6の外部キーの確認は、書く側のroleがINSERTだけでも通った。書込みの前の検査で、参照の更新の試験が配送で必ずdead letterになるeventを書いていたことが分かり、試験を直した。移す元の性質の証拠は、[I3-01c](../measurements/I3-01c-receipts-outbox-pap.md)（§3 取得、§5 試験、§6 欠陥注入15件）と[I1-07](../measurements/I1-07-audit-port-retraced-mock.md)（監査portとSQLiteのホストの配送）の記録にある。

## Rollback

- acceptedになる前は、何も変わらない。
- I3-04cの後なら、パッケージを外し、試験側の参照実装に戻す（0.0.0でprivate、外部の利用者なし）。

## POに決めてほしいこと

2026-12-16のPO決定: 提案どおりacceptedにした。1〜3は提案どおり（案A）。4は、今は決めずに後で決める。

1. このADRの採否（P3をoutboxの配送だけにすること。receiptと観測の集計の見直しの時）
2. 置き場所: 新しいパッケージ`@accesskit/audit-kysely`にするか（名前を含む）
3. 送信の期限: 案A（パッケージが作る。timerの例外を1つ足す）か、案B（ホストが渡す）か（§4）
4. sinkの答えを正規化する処理を`@accesskit/audit`にまとめるか（別のdelta。今は決めずに、後で決めてもよい）
