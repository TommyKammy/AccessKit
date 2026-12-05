# I1-04 | 更新・失効transaction（version・二層epoch・write constraints）

- 実施日: 2026-12-05 JST
- ブランチ: `i1/04-write-transaction`（main `b38ff98`の上）
- 受入: I03（更新対失効の競合: DBで順序が確定、旧epochで更新できない）、I05（tenant・owner・role等を変更できない）、I10（他の主体のrole変更で無関係な主体の読取・cursorが失効しない。対象の主体は失効する）
- ADR-016の追加条件（DOC-01）: 失効はcommit時点で有効。更新はtransaction内で合成epoch・version・認可を再確認する。SQLite・PostgreSQLのどちらの方式を使ったかを記録する
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite 3.54.1）、pnpm 12.23.0、TypeScript 6.0.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `examples/reference-host/src/write.mjs`（新規） | `openTicketWriter(path, { busyTimeoutMs })`。更新専用の読み書き接続で、`updateTicket(...)`を`BEGIN IMMEDIATE`の1つのtransactionで実行する（§2） |
| `src/host.mjs` | `PATCH /v1/tickets/:id`（本文の検査、`enforceWrite`、transactionの結果による応答、1回の判定し直し）。単体GETの200に`ETag`。依存に`writer`を加えた（渡さなければPATCHは405） |
| `src/db.mjs` | ticketのtrigger（再挿入・削除・鍵の変更・versionを進めない変更を拒否） |
| `src/directory.mjs` | 主体snapshotのSQL（`PRINCIPAL_SNAPSHOT_SQL`）と`snapshotOfRow`をexportした（transactionの中で同じSQLを使う） |
| `test/write.test.mjs`（新規、18件） | §3 |
| `test/list.test.mjs`・`test/cursor.test.mjs` | ticketを削除したり、versionを戻したりしていた箇所を、versionを進める形に直した。追加した行は、削除の代わりにrestrictedにして隠す |
| `test/host.test.mjs` | 200の応答ヘッダーの許可リストに`etag`を加え、値を確かめる |
| ADR | ADR-040（proposed）を追加。ADR-016の検証の記録とREADMEを更新した |

coreとenforcementのコードは変えていない。新しい依存はない。

## 2. 仕様（ADR-040）

**方式: SQLiteの書込みtransactionの直列化（`BEGIN IMMEDIATE`）。**

- 更新専用の接続で、何かを読む前に書込みロックを取る。再確認からCOMMITまでの間に、他の接続は変更をcommitできない。
- transactionは`await`を含まない（BEGINからCOMMITまで同期的に走る）。
- busy timeoutは既定2,000 ms。ロックを取れなければ`busy`で、何も読まず何も変えない（503）。

transactionの中で、次の順に確かめる。

1. 主体のsnapshotをdirectoryと同じSQLで読み、合成epochが書込み判定のepochと同じか確かめる（`stale`）。
2. ticketのversionが認可したversionか確かめる（`conflict`）。
3. 認可を、このsnapshotとこの行で再度行う。policyが同じで、`update`がallowで、変更する全fieldを含むこと（`denied`）。
4. 変更後の業務規則（`status`は3値のどれか、`title`は1〜200 code pointで制御文字なし）を確かめる（`invalid`）。
5. `title`・`status`と`version = version + 1`だけをUPDATEする。WHEREにversionを入れる。
6. 読み直して、変えた列とversion以外が変わっていないことを確かめる。違えばROLLBACKして例外。

**応答:**

| 場合 | 応答 |
|---|---|
| 本文が不正（content-type、1 MiB超、UTF-8でない、JSONでない、重複キー、深さ16・10,000 node超、キーが`expectedVersion`・`patch`以外、型違い） | 415・413・400（ticketを読む前） |
| 読込み・判定の拒否（なし、別tenant、grantなし、mandatory deny、無効なmembership、policyなし） | 404（GETと同じ本文） |
| `validateWrite`の拒否（未知のfield、許されないfield、型違い、空のpatch） | 400 |
| `expectedVersion`が読込み時のversionと違う、transactionで行が変わっていた | 409 `version_conflict` |
| 業務規則 | 400 |
| transactionで`stale`・`denied` | snapshotを取り直して1回だけ判定し直す。2回目も`stale`なら503、`denied`なら404 |
| `busy`、commit_unknown（transactionの例外） | 503 |
| 確定 | 200 `{"item":…}`と新しいversionの`ETag`。応答を出さない場合は204 |

`operationId`はI1-05まで未知のキー（400）。

## 3. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 302 tests / pass 302 / fail 0（I1-03の285件に17件を加えた）。PR #22のレビューの修正の後は303 tests / pass 303（§5） |
| `node --test examples/reference-host/test/` | 67件pass（I1-03の50件と`write.test.mjs`の17件。修正の後は68件） |
| `node --test examples/reference-host/test/write.test.mjs`（8回続けて） | 8回ともfail 0（worker threadの試験を含む） |
| `pnpm run package:check` | ok（exit 0）。パッケージの内容は変えていない |

`pnpm run bench`は実行していない。`authorize`・`enforceRead`・`enforceWrite`のコードは変えていないため。

| 試験 | 内容 |
|---|---|
| 確定 | GETの`ETag`が`"1"`。agentが`{expectedVersion:"1", patch:{status, title}}`を送ると200。本文は読取りprofileで封印した確定後の行、`ETag`は`"2"`。DBの行は`title`・`status`・`version`だけが変わり、別tenantの同じIDの行は変わらない。ログは1件で、ID・主体・tenant・値・patchを含まない |
| versionの競合 | 同じversionからの2回目の更新は409 `version_conflict`。存在しないversionも409。行は1回目の結果のまま |
| 拒否は404 | 更新のgrantがない所有者（employee）、更新のgrantがないservice、無効なmembership、restricted（mandatory deny）、存在しないticket、別tenantの主体: どれもGETの404と同じ鍵の本文。更新できないticketに未知のfieldを送っても404（存在が分からない） |
| I05（API） | `tenantId`・`id`・`ownerId`・`restricted`・`version`・`priority`・`internalNote`・`role`・`roles`・`classification`、許されるfieldとの混在、型違い、空のpatch: どれも400で、行は1 byteも変わらない。writerに書込み可能でないfieldを直接渡すと例外 |
| I05（DB） | `tenant_id`・`id`の変更、versionを進めないUPDATE、versionを戻すUPDATE、DELETE、`INSERT OR REPLACE`、UPSERT: どれもtriggerが拒否する |
| 業務規則 | `deleted`・`Open`、空の`title`、NUL・改行を含む`title`、201文字: 400。絵文字200文字（code point数）は200 |
| 本文 | §2の表の各場合が415・413・400。存在しないticketでも同じ答え。401が先、PATCHのある経路の405は`Allow: GET, PATCH`、一覧のPATCHは405 `Allow: GET`。深さ16は本文の検査を通る（validateで400） |
| I03（判定とtransactionの間の失効） | 判定の後、transactionの前に対象の主体のroleを外す。transactionは`stale`、判定し直しは`authorize`で拒否、404。ログは`[rejected, stale]`、`[refused, retried]`。行は変わらない |
| I03（確定の直後の失効） | COMMITの直後にroleを外す。204（本文・ETagなし）、ログは`committed`で応答は`withheld`（`final_check`）。確定は残り（version 2）、その後のGETは404 |
| I03（実DB、別スレッドの失効） | worker threadの別接続が、`BEGIN IMMEDIATE`でrole_assignmentsを削除し（triggerがepochを進める）、300 msロックを保持してからcommitする。保持中に更新を送ると、判定はcommit前の状態でallow、transactionはロックを待つ（待ち時間250 ms以上を確認）。commitの後に新しいepochを読み`stale`、判定し直して404。行は変わらない。roleを戻すと同じ更新は200 |
| busy | busy timeout 50 msのwriterで、別スレッドが400 msロックを保持する間に更新すると503、ログの理由は`busy`。行は変わらない |
| I10（更新） | 無関係な主体（u-bystander）のroleを、更新20回の判定とtransactionの間に毎回変える: 20回とも200、`stale`と再試行は0回。<br>・主体自身のroleを1回変える: 1回判定し直して200。毎回変える: 2回とも`stale`で503。<br>・自tenantのpolicy epochを進める: 1回判定し直して200。別tenantのpolicy epoch: 再試行なしで200 |
| I10（読取り） | 無関係な主体のroleを、単体GET 20回の読込みのたびに変える: 20回とも配送、再試行0回、すべて最終確認で確定。読み手自身のroleを毎回変える: 配送されず、再試行あり。cursorの部分はI1-03（`cursor.test.mjs`）で確認済み |
| 行の競合 | 判定の後、transactionの前に別接続が行を更新する: 409、DBには相手の変更だけが残る |
| policyのrevision | 判定の後、transactionの前に、更新のgrantを外したrevision 2を有効にする（epochは同じ）: transactionは`denied`、判定し直しは拒否で404。行は変わらない |
| ホストの障害 | writerが例外を投げる: 503（commit_unknown）、ログに例外の文言はない。行は変わらない |
| 変更後検証 | 試験用のtriggerが、`title`の更新で`internal_note`も変える: 手順6が検出し、ROLLBACKして503。行は元のまま |

## 4. 試験が欠陥を検出すること

参照ホストに、17通りの欠陥を1つずつ入れて`node --test examples/reference-host/test/`を実行した。**結果: 16通りで試験が失敗した。**

| 区分 | 欠陥（すべて検出） |
|---|---|
| transaction | epochの再確認を外す。`BEGIN IMMEDIATE`を`BEGIN`（DEFERRED）にする。versionの再確認を外す。認可の再確認を外す。policyの再確認を外す。業務規則を外す。変更後検証を外す。writerが書込み可能でないfieldを受ける |
| ホスト | `expectedVersion`を無視する。`stale`の後に判定し直さない。重複キーを許す。DTOの上限を外す。本文の余分なキーを許す |
| DB | versionを進めない変更を許す。削除を許す。`tenant_id`の変更を許す |

**`BEGIN`（DEFERRED）の欠陥:** 実DBの試験（worker thread）とbusyの試験が失敗した。最初の読取りでは書込みロックを取らないので、未commitの失効の前のepochを読めてしまう。その後、書込みへの格上げで`SQLITE_BUSY`になり、更新は503になる（行は変わらないが、順序はDBで確定していない）。

**検出されなかった1通り（等価）:** UPDATEのWHEREから`AND version = ?`を外す欠陥。手順2で、書込みロックの下でversionを確かめている。COMMITまで他の接続は変更をcommitできないので、どの実行でも結果は同じである。多重の防御として残す。

## 5. PR #22のレビューの修正

**指摘（P2）: PATCHの本文を読む間に、requestの期限が効かない。** 期限はrequestのsignalをabortするが、本文の読込み（`for await`）はsignalを見ていなかった。認証済みのクライアントが、宣言した長さより短い本文を送って待つと、期限を過ぎても接続と受け取った本文が残る。

- **修正:** 本文をlistenerで読み、requestのsignal（期限、クライアントの切断）がabortしたら読込みをやめる。503 `unavailable`を返し、接続を閉じる（`connection: close`）。ログの結果は`body_deadline`。413と503では、残りの本文を読まない。
- **試験:** TCPの接続で、`Content-Length`を宣言して本文の半分だけを送る（期限150 ms）。期限の後に503が返り、`connection: close`で接続が閉じる。行は変わらない。
- **欠陥注入:** signalのlistenerを外すと、この試験が失敗する（期限の20倍待っても接続が残る）。

**結果:** `pnpm test`は303 tests、pass 303。`write.test.mjs`を5回続けて実行し、5回ともfail 0。

## 6. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | `operationId`、operation receipt、監査outboxを同じtransactionに入れる。commit_unknown（503）の後に、クライアントがreceiptで結果を照合できるようにする。PATCHの応答に`receipt`を加える | I1-05 |
| 2 | PostgreSQLの方式（行ロックまたは認可版のCAS、不一致は`STALE_CONTEXT`）と記録 | I3-01 |
| 3 | 更新の`stale`・`busy`・`conflict`・commit_unknownを運用指標に出す（今はログだけ） | I1-08（Gate）までに |
| 4 | 管理コマンド（owner・restricted等の変更）は未実装。実装するときは、一般の更新とは別のaction・別のtransactionにする | 後続（需要があれば） |
| 5 | 一覧の項目には`ETag`がない。一覧から直接更新するクライアントは、単体GETでversionを取る | I1-08で見直す |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 7. 依存差分

外部依存の追加はなく、lockfileの差分もない。

## 8. 安全上の残余リスク・未検証

- **同期的なbusy wait:** `node:sqlite`は同期API。ロックを待つ間（最大2,000 ms）、そのprocessのイベントループは止まる。参照ホストでは、書込みの直列化を優先する。高い並行度のホストは、書込みを専用のworkerに置くか、PostgreSQL（I3-01）を使う。
- **単一processの前提:** 試験は1つのprocess（と1つのworker thread）だけで行った。複数processでも、SQLiteのDBロックは同じく働くはずだが、確かめていない。
- **確定後の配送窓:** 確定の後、応答の最終確認の前に失効がcommitされれば応答は出さない（204）。最終確認を通った後にcommitされた失効は、その応答に間に合わない（03 §4の配送窓）。
- **commit_unknownの照合:** I1-04では、503の後に結果を照合する手段がない。transactionの例外では実際にはROLLBACKしているが、クライアントには分からない。I1-05のreceiptで扱う。
- **ETag:** 単体GETの200に、本文の外のメタデータ（version）が加わる。値は判定で使ったversionで、本文のfieldではない。versionから更新の回数が分かる。
- **ADR-040はproposed:** 採否はPOが決める。
