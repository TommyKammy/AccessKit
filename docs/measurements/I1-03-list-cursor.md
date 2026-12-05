# I1-03 | opaque cursor（scope・epoch・期限）と開示fieldに限るfilter

- 実施日: 2026-12-05 JST
- ブランチ: `i1/03-list-cursor`（main `68dda3d`の上）
- 受入: I04（cursorを、別の主体・filter・epoch・期限で拒否する）。I10のうち一覧の部分（無関係な主体のrole変更でcursorが失効しない。対象の主体は失効する）
- PO決定（2026-12-05）: filterを入れる。`status`を、全候補grantが開示するときだけ受ける。そのために`QueryPlan`に`disclosedFields`を加える
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite）、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/core/src/plan.ts`・`contract.ts` | `ok`のplanに`disclosedFields`（全候補grantが開示するfield。actionの`fields`の順、`hardProhibitedFields`を除く）を加えた（追加だけ） |
| `packages/core/test/plan.test.mjs`・`contract.typetest.ts`、`test/property/plan.property.test.mjs` | `disclosedFields`の値（employee、agent、両方、l1-responder）。allowの行の`fields`が`disclosedFields`を含むこと、共通部分そのものであることを性質試験で確かめる |
| `examples/reference-host/src/plan-sql.mjs` | `pageQueryOf(plan, mapping, { filters, after, limit })`: planのWHERE句、filter（`disclosedFields`にあるfieldだけ）、`id > after`、`ORDER BY id COLLATE BINARY`、`LIMIT` |
| `src/db.mjs` | `listIds(plan, page)`を`pageQueryOf`で作る |
| `src/host.mjs` | 一覧のqueryの解析（`limit`・`status`・`cursor`、各1回だけ）。cursorの記録（server-side、32 byteの乱数、5分、最大`maxCursors`件）。1行先読みで`nextCursor`。cursorの束縛の確認。依存に`now`・`cursorTtlMs`・`maxCursors`を加えた |
| `test/cursor.test.mjs`（新規、8件） | §3 |
| `test/plan-sql.property.test.mjs` | キーセットとfilterの性質試験（1件）を加えた |
| `test/list.test.mjs` | I1-02の一致の試験を、`nextCursor`の付いたページに合わせた |
| ADR | ADR-039（proposed）を追加。ADR-038・ADR-007・READMEを更新した |

新しい依存はない。

## 2. 仕様（ADR-039）

**`disclosedFields`:** `authorize`は、一致したgrantのfieldの和を返す。allowの行は少なくとも1つの候補grantに一致するので、全候補grantの共通部分は、どの行の`fields`にも入る。例: employeeは`id, title, status`、agentとemployeeを両方持つ主体は`id, title, status`、l1-responderは`id, title`。

**filter:** `?status=S`。

- fieldが`disclosedFields`になければ400（主体のgrantだけで決まり、行には依存しない）。
- 値はpercent-decode（`+`は空白にしない）。空、NUL、2,048 bytes超、重複は400。URLの上限（2,048文字）が先に効く。
- planのWHERE句の後、`ORDER BY`・`LIMIT`の前に、束縛変数と`COLLATE BINARY`で比べる。

**cursor:**

- ページの大きさより1行多く読み、次があるときだけ`"nextCursor"`を付ける。
- 記録はtenant、主体、type/action、policy ref（digest・revision）、`accessEpoch`、filter、sort（`id`）、位置（ページの最後のID）、期限（5分）を持つ。
- `?cursor=C`は同じfilterで使う。`limit`は変えてよい。
- 拒否は、どの理由でも400 `invalid_cursor`の同じ本文。理由はログだけ（`unknown`・`expired`・`actor`・`filter`・`plan`・`stale`）。handle・ID・主体はログに書かない。
- `expired`・`plan`・`stale`は記録を消す。`actor`・`filter`・`unknown`は消さない。
- ページの最終確認で作り直したときも、新しいplanをcursorと照合する（epochが変わればcursorを拒否する）。

## 3. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 283 tests / pass 283 / fail 0（I1-02の274件に9件を加えた） |
| `node --test examples/reference-host/test/`（2回続けて） | 2回とも47件pass（最後の試験を加える前）。最後の試験を加えた後の`pnpm test`で参照ホストは48件 |
| 性質試験（`AK_SEED`=1・42、`AK_RUNS=4000`） | どちらもpass |
| `pnpm run package:check` | ok。`@accesskit/core`のtarballは24 files・31,505 bytes（I1-02は31,162）。core-authzのgzipは10,586 bytes（予算20 KiB） |

`pnpm run bench`は実行していない。`authorize`・`enforceRead`のコードは変えていないため。

| 試験 | 内容 |
|---|---|
| ページの連結（`cursor.test.mjs`） | 30行のticket（所有者・restricted・status・priorityを変えた）。employee・agent・auditor・employee+auditor・l1-responderについて、limit（1・2・3・7・既定）×filter（なし・open・resolved・closed・`Open`）で、`nextCursor`をたどる。<br>・最後のページ以外は満杯で、最後のページだけcursorがない。空の最後のページはない。<br>・itemsの連結は、単体GETで200になるticket（filterのstatusと等しいもの）の本文を、ID順に並べたものとbyte単位で同じ |
| 別の主体・filter・unknown | 別の主体（同じgrantのadmin）、別のtenantの主体、filterを外す、filterを変える、handleを1文字変える: どれも400 `invalid_cursor`、同じ鍵の本文。ログの理由は`actor`・`filter`・`unknown`で、handle・ID・主体はない。<br>・他人の誤用の後も、持ち主はcursorを使える。`limit`を変えてよい。<br>・不正な形のhandle、cursorの重複は400 |
| epoch・policy | 無関係な主体のrole変更の後も、cursorは使える（I10）。<br>・主体自身のrole変更: `stale`で400、記録は消える（同じroleに戻しても`unknown`）。<br>・tenantのpolicy epochを進める: `stale`。<br>・同じ規則をrevision 2として有効にする（epochは同じ）: `stale`。<br>・続きのページを読む間にepochが変わる: 作り直しのページを返さず`stale` |
| 期限と上限 | 発行から5分−1 msは使える、5分を過ぎると`expired`。`maxCursors=2`で3つ発行すると、最初のものが`unknown` |
| キーセットの位置 | 1ページ目の行を隠し、位置より前に行を加えても、2ページ目は1ページ目の最後のIDの次から始まり、重複も抜けもない |
| filterの開示 | l1-responderの`status`のfilterは、どの値でも400（`filter_not_disclosed`）、filterなしは200。<br>・auditorの`closed`は、auditorに見えるclosedのticketだけ。`open`は空。<br>・値: 空、`%ZZ`、`%00`、重複、名前だけ、未知の名前は400。2,049文字は414（URLの上限）。`op%65n`は`open`。parameterの順は結果に影響しない |
| キーセットとfilterの性質試験 | 型を宣言しない表（20〜60行。NULL、型違い、範囲外、NUL、不正なID、別tenantを含む）に、ランダムなpolicy・主体・ページの大きさ（1・2）・filter（なし、open・resolved・closed、ランダムな文字列）で、`pageQueryOf`のページを位置でたどる。<br>・連結は、単体の経路でallowの行のうち`status`がfilterと等しい行を、ID順に並べたものと同じ。<br>・filterのfieldが`disclosedFields`にないときだけ`filter_not_disclosed`。<br>・500 runのうち、ページをたどった148 run、複数ページ59 run、`filter_not_disclosed` 75 run |

## 4. 試験が欠陥を検出すること

参照ホストとcoreに、17通りの欠陥を1つずつ入れた。**結果: 17通りすべてで試験が失敗した。**

| 区分 | 欠陥 |
|---|---|
| cursorの束縛 | 主体・tenantの確認を外す。tenantだけを比べる。filterの確認を外す。epochの確認を外す。policy refの確認を外す。作り直しのときにcursorを照合しない |
| 期限と記録 | 期限を確かめない。期限の比較を1 msずらす。`stale`の記録を消さない。古い記録を消さない |
| キーセット | 位置を使わない。1行先読みをしない。満杯のページにはいつもcursorを付ける。`id > ?`を`>=`にする |
| filter | 開示の確認を外す。filterをSQLに入れない |
| core | `disclosedFields`を共通部分ではなく和にする |

**最初の実行で残った1通り:** policy refの確認を外す欠陥。試験では、policyの変更はいつもepochの変更と一緒だった。epochを変えずに別のrevisionのpolicyを有効にする試験を加え、検出することを確かめた。

## 5. PR #21のレビューの修正

**指摘1（P1）: 保護のprofileを見ずにfilterを受けている。** `disclosedFields`はgrantだけを見る。profileが`{ field: 'status', effect: 'remove' }`なら、応答から`status`は除かれるが、`?status=open`で返る行から値が分かる。

- **修正:** profileの保護後の出力schema（`protectedSchemaOf`）に、そのfieldがあり、固定値（`const`）でないときだけfilterを受ける。違えば400（`filter_not_shown`）。
- **試験:** `status`をremove・blockするprofileで、agentの`?status=open`・`closed`は400。filterなしは、removeでは`status`のない200、blockでは全行の拒否で503。
- **未検証:** maskの場合は、例のcatalogでは`status`が書込みのfieldなので、profileの検査がmaskを拒否する（`mask_writable`）。maskの分岐（`const`）は試験で通っていない。

**指摘2（P2）: 一覧の後、読込みの前に変わった行が、filterと食い違って返る。** 行ごとの`authorize`はfilterを見ない。最終確認のversionは読込み時のものなので、先に変わった行は確認を通る。

- **修正:** ページの最終確認で、読み直した各行がfilterに一致することも確かめる。違えば1回作り直し、それでも違えば503。
- **試験:** 1行目を読む間に、2行目（open）をclosed（新しいversion）にする。ページは作り直され、`open`の行だけ（1行目と3行目）になる。

**欠陥注入（2通り、どちらも検出）:** 保護の確認を外す。filterの再確認を外す。

**結果:** `pnpm test`は285 tests、pass 285。

## 6. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | 更新・削除と一覧の競合、失効の有効時点とTOCTOU（ADR-016の追加条件） | I1-04 |
| 2 | cursorの記録はプロセスのメモリにある。複数のprocessでは、ホストの共有store（とその掃除）が要る。PostgreSQLでは表かKVに置く | I3-01 |
| 3 | epochの粒度の計測（I10の率: 無関係な主体の読取・cursorの`STALE_CONTEXT`率が0）。この試験は1件の確認だけ | I1-04 |
| 4 | 第二のfixture（Project）のfilter・sort。sortはIDだけで、別のsortには、sortのfieldも`disclosedFields`にあることと、安定なtie-breakが要る | I1-08 |
| 5 | 一覧の`cursor_refused`（理由ごと）・`filter_not_disclosed`を運用指標に出す | I1-08（Gate）までに |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 7. 依存差分

外部依存の追加はなく、lockfileの差分もない。

## 8. 安全上の残余リスク・未検証

- **cursorの記録の上限:** 1人が多数のcursorを作ると、他人の古いcursorが先に消える（最大10,000件、古い順）。主体ごとの上限はない。認証済みの主体だけが作れる。
- **時間による手掛かり:** cursorの拒否の理由によって、処理の量（planを作るかどうか）が違う。応答時間は測っていない。本文とstatusは同じ。
- **ページの間の一貫性:** キーセットは固定snapshotを保証しない（03 §5）。ページの間に変わった行は、次のページでは今の状態で判定される。
- **filterは1つ、等価だけ:** 範囲・部分一致・複数の値は扱わない。追加するときは、そのfieldが`disclosedFields`にあることを同じように確かめる。
- **`+`の扱い:** queryの`+`は空白にしない（`decodeURIComponent`）。HTML formの`application/x-www-form-urlencoded`とは違う。
- **ADR-039はproposed:** 採否はPOが決める。
