# ADR-040 | 参照ホストの更新transaction（SQLiteの書込み直列化で失効との順序を確定し、transaction内でepoch・version・権限を再確認する）

- Status: accepted（DOC-02、2026-12-16 PO決定）。起案: I1-04、2026-12-05。I1-05（ADR-041）で`operationId`・receipt・outboxを加え、応答を改めた
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-016（二層のepoch。DOC-01の追加条件）、ADR-023（allow以外は同じ404）、ADR-027（書込みDTOの検証）、ADR-028（enforcementの合成）、ADR-032（ホストのDBの規則）、03 §4 更新、04 §4・§5、contracts/11 §4（`PATCH /v1/tickets/:id`）、12 INV-11・INV-13

## Context

I1-04の受入は次の3つである。

- I03: 更新と失効の競合で、DBが順序を確定する。古いepochでは更新できない。
- I05: 一般の更新では、tenant・owner・role等を変更できない。
- I10: 他の主体のrole変更で、無関係な主体の読取・cursorは失効しない。対象の主体は失効する。

ADR-016の追加条件（DOC-01）は次を求める。

- 失効は、epochを進めた文のcommit時点で有効にする。
- 更新は、同じtransactionの中で、合成epoch・resource version・必要な認可を再確認してから確定する。
- SQLiteは書込みtransactionの直列化、PostgreSQLは行ロックまたはCASで順序を一意にする。どちらを使ったかを記録する。

enforcement（E1-01）の`enforceWrite`は、load → authorize → `validateWrite` → commitの順に合成する。commitには、検証済みの変更、target（version・action）、判定の`accessEpoch`だけを渡す。再確認とcommitはホストの責任である。

## Decision（提案）

### 1. API（参照ホスト）

- `PATCH /v1/tickets/:id`。本文は`{"expectedVersion":"<version>","patch":{...}}`だけ。
  - JSON（`application/json`、UTF-8）。1 MiB以下（04 §5）。重複キーなし。DTOの上限（深さ16、10,000 node）。
  - 違えば、415・413・400。ここではticketを読まないので、ticketの有無で答えは変わらない。
  - 本文の読込みにも、requestの期限（`deadlineMs`）とクライアントの切断が効く（PR #22のレビュー）。本文を最後まで送らないクライアントには、期限で503を返し、接続を閉じる。413と503では、残りの本文を読まない。
- `operationId`はI1-05で入れる（operation receiptと一緒に）。それまでは未知のキーとして400にする。冪等性の鍵を受けて無視することはしない。
- 単体GETの200に`ETag: "<version>"`を付ける。値は、本文を認可・最終確認したversionである。クライアントは、これを`expectedVersion`に入れる。
- 応答は次のとおり。
  - 確定し、応答も出せる: 200 `{"item":<封印済みの本文>}`と、新しいversionの`ETag`。I1-05で`receipt`を加える。
  - 確定したが応答を出さない: 204（本文・ETagなし）。確定は取り消さない（04 §4）。
- 403は使わない。allow以外は、GETと同じ404にする（ADR-023）。

### 2. 判定と検証（`enforceWrite`）

- 読み込んだticketで`update`を判定する。STALE_CONTEXTなら、snapshotを取り直して1回だけ判定し直す。
- `validateWrite`は`patch`を判定に照らす。actionのfield（`title`・`status`）のうち、grantが許すものだけを受ける。それ以外のキーが1つでもあれば、`patch`全体を拒否する（400）。
  - `tenantId`・`id`・`ownerId`・`restricted`・`version`・`priority`は、catalogのfieldではないので`UNKNOWN_FIELD`。
  - `internalNote`はfieldだが、`update`のfieldではないので`FIELD_NOT_ALLOWED`。
- `expectedVersion`が、読み込んだversionと違えば409（allowの後なので、更新できる主体にだけ分かる）。

### 3. 更新transaction（`examples/reference-host/src/write.mjs`）

**方式: SQLiteの書込みtransactionの直列化。** 更新専用の読み書き接続（busy timeout付き）で、`BEGIN IMMEDIATE`のtransactionを1つ実行する。

- 何かを読む前に書込みロックを取る。そのため、再確認からCOMMITまでの間に、他の接続（同じprocessでも別のprocessでも）は変更をcommitできない。
- 失効は、directoryの表へのUPDATEである。DBのtriggerが、同じ文で主体のepoch（またはtenantのpolicy epoch）を進める（ADR-032）。したがって、どの失効も、DBが更新の前か後かに順序付ける。
  - 更新がロックを取る前にcommitされた失効: 更新はtransactionの中で新しいepochを読み、確定しない（`stale`）。ホストは、取り直したsnapshotで1回だけ判定し直す。失効していれば、その判定が拒否する（404）。
  - 更新の後の失効: 更新のCOMMITを待つ（busy timeout）。更新は失効の前の状態で判定されている。
- transactionは`await`を含まない。BEGINからCOMMITまで同期的に走るので、同じprocessの他の処理も間に入らない。
- busy timeoutの間にロックを取れなければ、何も読まずに諦める（`busy`、503。何も変わらない）。

transactionの中で、次の順に確かめる（03 §4「transaction内で現在のepochとresource version、権限を再検証」）。

1. 主体のsnapshotをdirectoryと同じSQLで読む。合成epochが、書込み判定のepochと同じであること（違えば`stale`）。
2. ticketをtenantの中で読む。versionが、認可したversionであること（違えば`conflict`、409）。
3. ホストの認可を、このsnapshotとこの行でもう一度行う。有効なpolicyが判定時と同じで、`update`がallowで、変更する全fieldを含むこと（違えば`denied`。1回判定し直し、それでも違えば404）。
4. ticketの業務規則を、変更後の状態で確かめる。`status`は`open`・`resolved`・`closed`のどれか。`title`は1〜200 code pointで、制御文字を含まない（違えば`invalid`、400）。
5. 書込み可能な列（`title`・`status`）と`version = version + 1`だけをUPDATEする。WHEREに手順2のversionを入れる。
6. 行を読み直す。変えた列と、1つ進んだversion以外が変わっていないこと（変更後検証、S08）。違えばROLLBACKして例外（commit_unknown、503。実際には何も変わらない）。

I1-05で、operation receiptと監査outboxを同じtransactionに加える。

- **RV-01で改めた順（2026-12-19。DOC-17 R-02、[RV-01の記録](../measurements/RV-01-write-oracles.md)）:** 上の手順2（versionの比較）が手順3（権限）より先だったため、ホストが許さない行でも`conflict`（409）が返り、行があることとversionが分かった。参照ホストの取引（SQLiteの`write.mjs`、PostgreSQLの参照`pg-host.mjs`）は、受領 → 手順1（epoch）→ 行を読む（なければ`denied`）→ 手順3（権限。今の行で）→ versionの比較（行のversionと`expectedVersion`が、どちらも認可したversionであること。違えば`conflict`）→ 手順4（業務規則）の順にした。facadeの`writeRoute`と旧入口は、`conflict`・`invalid`も、決定が今も立つと確かめてから409・400にする（ADR-060「RV-01で改めたこと」）。

### 4. DBの規則（ticket）

ADR-032のdirectoryの表と同じく、ticketの表にtriggerを置く。どの接続にも効く。

- `tickets_insert_once`: 同じ鍵の再挿入（`INSERT OR REPLACE`・UPSERTを含む）を拒否する。
- `tickets_no_delete`: 削除しない。
- `tickets_keys_fixed`: `tenant_id`・`id`を変えない。
- `tickets_version_forward`: どのUPDATEもversionを進める（versionを変えないUPDATEも拒否する）。

これで、versionとIDは、別の状態に再利用されない（03 §3「ID再発行、削除再作成でも旧versionを再使用しない」）。`owner_id`・`restricted`等をDBで固定しないのは、別の管理コマンド（03 §4、未実装）が変えるためである。一般の更新では、手順5のUPDATEが列を限定し、手順6が確かめる。

## Alternatives

- **`BEGIN`（DEFERRED）:** 最初の読取りではロックを取らない。失効のtransactionが書込みロックを持っている間に、古いepochを読めてしまう。その後、書込みロックへの格上げで`SQLITE_BUSY`になる。却下。欠陥注入で、実DBの試験（worker thread）が失敗することを確かめた。
- **WALモード:** 読取りと書込みが互いを待たない。ただし、書込みどうしの直列化は同じである。I0からの読取り接続の前提を変えないため、I1-04では既定のrollback journalのままにする。複数processのホストではWALを検討する（I3-01ではPostgreSQL）。
- **再確認をtransactionの外で行う（UPDATEのWHEREにversionだけ入れる）:** versionはresourceの変更を検知するが、主体の失効は検知しない。却下。
- **`operationId`を受けて無視する:** 再送が冪等であるとクライアントが誤解する。却下。I1-05まで400にする。
- **resourceの属性変更でepochを進める:** 無関係な主体の読取り・cursorまで失効する（ADR-016で却下した粒度）。resourceの変更はversionで検知する。

## Security invariants

INV-11（epoch・versionの変更後に、古い判定でcommit・返却しない）、INV-13（tenant・id・owner・role・classification・versionは一般の更新で変えない）、INV-14（ログにID・値・patchを書かない）、INV-02（tenant分離）

## Compatibility

- 参照ホストに`PATCH /v1/tickets/:id`を加える（`writer`を渡したときだけ。渡さなければ405、`Allow: GET`）。
- 単体GETの200に`ETag`が加わる。本文は変わらない。
- ticketの表にtriggerが加わる。I1-03までの試験で、ticketを削除したりversionを戻したりしていた箇所は、versionを進める形に直した。
- `directory.mjs`の主体snapshotのSQLを、書込みtransactionから使えるようにexportした。coreとenforcementの変更はない。
- contracts/11 §4の`PATCH`の行との差分: `operationId`とreceiptはI1-05で入れる。403は使わない（ADR-023）。

## Verification evidence

I1-04（[記録](../measurements/I1-04-write-transaction.md)）。

## Rollback

`writer`を渡さなければ、PATCHは405になる（I1-03の挙動）。ticketのtriggerは、I1-03までの読取りの経路には影響しない。
