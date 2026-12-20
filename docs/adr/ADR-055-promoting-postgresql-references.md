# ADR-055 | PostgreSQLの参照実装を製品APIに上げる範囲と順（段階3）

- Status: accepted（DOC-03、2026-12-16 PO決定。提案どおり: 置き場所は`@accesskit/plan-kysely`のsubpath、`per_row`は試験側に残す、P3の候補はP1・P2の後に決める）。起案: DOC-03、2026-12-16。P2の`listPage`の形の改め案（DOC-11、外部レビューH-3）は、2026-12-18にPOが提案どおりに決めた（「改め案（DOC-11、2026-12-18 PO決定）」）。I3-04dで実装した
- Date: 2026-12-16
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-037（PostgreSQL・Kysely adapter。I3-01c・I3-01dの置き場所）、ADR-039（cursor）、ADR-054（Shadow Evaluation・Dual Enforcement。置き場所）、ADR-016（epoch）、ADR-041（receipt・outbox）、DOC-02（段階3の前の棚卸し）、12 INV-11・INV-12・INV-14

## Context

I3-01〜I3-03は、PostgreSQLでの一覧・更新・shadow・確認の形を、試験側の参照実装として決めた（`packages/plan-kysely/test/`）。置き場所は、I3-01cのPO決定（2026-12-07）に従う。「製品APIは増やさない。どれもホストの表に依存するので、試験側の参照実装にする」。ADR-037（I3-01dで決めた形）とADR-054も同じ置き場所で、どちらも2026-12-16にacceptedになった（DOC-02）。

改善計画の段階3は、この参照実装を製品パッケージに上げる。試験側のままだと、次の問題が残る。

- **ホストは参照実装を写して直すことになる。** 参照実装は約1,800行ある（`pg-host.mjs` 328、`pg-shadow.mjs` 365、`observation.mjs` 251、`pg-list.mjs` 198、`pg-pap.mjs` 171、`pg-outbox.mjs` 152、`pg-compare.mjs` 145、`pg-cursor.mjs` 130、`pg-recheck.mjs` 67）。
- **確かめた性質がホストの写しには届かない。** 確かめた性質とは、判定の後の確認の順（INV-11）、1ページの文の数、cursorの拒否の種類、handleのdigestだけの保存である。これらは、試験（実PostgreSQL 80件）、文ごとの割込み（I3-03a）、故障注入の一覧（I3-03b・I3-03c）で確かめた。どれも参照実装を対象にしており、ホストの写しは対象外である。

一方、参照実装のホストへの依存は一様ではない。

| 参照実装 | ホストへの依存 |
|---|---|
| `pg-cursor.mjs`（cursorの共有store） | 表`list_cursors`はAccessKitの形。ホストに依存するのは、tenantsへの外部キーと、RLSのsettingの名前だけ |
| `pg-recheck.mjs`（判定の後の確認）、`pg-list.mjs`（一覧の1ページ） | 業務の表（表名、tenant・ID・versionの列、`PlanMapping`、filter、fieldと列の対応）、主体のsnapshotの読み方。どれも名前、mapping、関数で渡せる |
| `pg-host.mjs`（更新のtransaction） | 合成epochを持つ行のロック（主体とtenantの行、ADR-016のtrigger）、業務規則（`rulesHold`）、書込み可能な列。ホストの表と規則そのもの |
| `pg-outbox.mjs`・receipt（ADR-041） | 表の形はADR-041のもの。配送のportは`@accesskit/audit`にある |
| `pg-pap.mjs`（PAP） | policyの表、公開・有効化の権限の持ち方 |
| `pg-shadow.mjs`・`pg-compare.mjs` | 既存業務ホストの代役（規則、`ticket_assignees`）。段階の判断（`admits`・`differenceOf`）は小さい |
| `observation.mjs`（観測の集計） | なし（純粋な関数とnode:crypto） |

## Decision（提案）

### 1. 製品APIに上げる条件

参照実装は、次をすべて満たす部分だけを製品APIに上げる。

1. ホストへの依存を、次のどれかで受け取れる。
   - 検査できる名前（表・列・settingの名前。`COLUMN`・`SETTING`の正規表現で検査し、Kyselyで引用する）
   - 既存の`PlanMapping`
   - 契約の狭い関数（例: 同じtransactionで1文で主体のsnapshotを読む`snapshotOf`）
2. 前提（表、列とその型、RLS）を、起動時に検査関数で確かめられる。検査関数は`checkMapping`・`checkRls`と同じ形にする。
3. 参照実装で確かめた性質（文の数、確認の順、拒否の種類）を、同じ試験が製品APIの上で確かめる。

認可の判定は、これまでどおり`authorize`・`planAccess`がする。上げたコードは、ホストの業務規則も既存業務ホストの規則も判定しない。

### 2. 置き場所

`@accesskit/plan-kysely`のsubpath（`./cursor`、`./list`）にする。root（`.`）の公開APIは変えない。plan adapterだけを使うホストには、新しいコードは入らない。

- **新しいパッケージにしない理由:** 上げる2つ（cursor、一覧）は、ADR-037（一覧のplan）とADR-039（cursor）の範囲にある。peer（Kysely、`@accesskit/core`）も同じである。
- 更新・outboxを後で上げるときは、パッケージを分けるかどうかを改めて決める（§5）。

### 3. 上げるもの（順に、1つずつ別のIssue）

**P1（I3-04a）: cursorの共有store → `@accesskit/plan-kysely/cursor`**

- 表を作る文は、関数が文字列の配列で返す。
  - 名前は`cursorTableStatements({ table = 'list_cursors', tenantSetting = 'accesskit.tenant_id', tenantsTable })`とする。
  - 文を実行するのは表の所有者である。migrationはホストのものにする。
  - `tenantsTable`を渡したときだけ、外部キーを付ける。
  - 名前は検査し、引用する。
- `issueCursor`・`findCursor`・`forgetCursor`・`sweepExpired`・`refusalBeforePlan`・`refusalAfterPlan`の意味は、`pg-cursor.mjs`と同じにする。
  - 表名は引数で受け取る。
  - 既定値（期限5分、主体ごとに100件）と拒否の種類（`unknown`・`expired`・`actor`・`filter`・`plan`・`stale`）を変えない。
- handleは今と同じにする（32 byteの乱数、base64url 43文字）。表にはSHA-256だけを置く。
  - Web Cryptoで作る（`crypto.getRandomValues`、`crypto.subtle.digest`）。
  - 理由: 製品パッケージはneutral platform（Node組込みなし）で束ねて検査する（`package:check`）。今の`node:crypto`は使えない。
- `checkCursorTable(db, { table, schema })`を足す。列と型を確かめ、RLSは`checkRls`に任せる。

**P2（I3-04b）: 判定の後の確認と、一覧の1ページ → `@accesskit/plan-kysely/list`**

- resourceの記述子: `{ table, subjectType, mapping: PlanMapping, versionColumn, fieldColumns, filters }`
- ホストが渡す関数:
  - `snapshotOf(trx, principalId, tenantId)`: 同じtransactionで、1文で主体のsnapshotを読む。
  - `policyHolds(snapshot, policyEpoch)`: 既定はADR-016の参照ホストの形（`t<policy epoch>.`で始まる合成epoch）。
- `rowsChanged`・`epochConfirmed`・`listPage`の意味は、`pg-recheck.mjs`・`pg-list.mjs`と同じにする。次の点も変えない。
  - 確認の順: 行のversionとfilter、その後にepoch（INV-11）
  - policyが変わったときの`policy_changed`
  - 1回だけのやり直し
  - plan以外の行が来たら、ページを拒否する（INV-12）
  - 既存ホストの条件`host`と`hostReadFields`（ADR-054のdual）
- `listPage`は`batched`だけにする。
  - `per_row`は、I3-01dで測った比較の相手（SQLiteのホストの形）として、試験側に残す。
  - 1ページの文の数は、ページの大きさによらず一定のまま（ADR-037 I3-01d: 最初のページ10、次のページ11）。
- DOC-11の決定（2026-12-18）: 項目は、ホストが渡すpresenterを必ず通す。presenterは判定の直後、判定の後の確認の前に呼ぶ。保護で隠した項目でのfilterは`filter_not_shown`で拒否し、`filterKey`は参照ホストと同じ形にする。presenterを作る部品は`@accesskit/enforcement`が出し、出力のDLPの予算は1ページで1つにする（「改め案（DOC-11、2026-12-18 PO決定）」）。実装はI3-04dで行う。

### 4. 上げないもの（今は試験側のまま）

| 参照実装 | 理由 | 見直す時 |
|---|---|---|
| 更新のtransaction（`pg-host.mjs`の`updateTicket`） | ロックする行は、ホストが合成epochをどこに持つかで決まる（ADR-016）。業務規則と書込み可能な列も、ホストのもの | あるホストの更新がこの形に従い、ロックの部分を関数の契約で書けるようになったとき |
| receiptとoutbox（`operation_receipts`、`audit_outbox`、`pg-outbox.mjs`） | 表の形はADR-041のもので、P1に近い。ただし、配送は`@accesskit/audit`のport、書込みは更新のtransactionの中にある | P1・P2の後。P3の候補 |
| PAP（`pg-pap.mjs`） | policyの表と、公開・有効化の権限の持ち方は、ホストのもの | 2つ目のホストがPAPを持つとき |
| shadow・比較（`pg-shadow.mjs`、`pg-compare.mjs`） | 既存業務ホストの代役を含む。段階を進める判断は、ホストごとにPOが行う（ADR-054） | 最初の既存業務ホストへの適用の後 |
| 観測の集計（`observation.mjs`） | 依存はないが、使うのはshadowの段階だけ | shadow・比較と一緒に。P3の候補 |
| 試験の道具（`run-postgres.mjs`、`pg-support.mjs`、`pg-interleave.mjs`、`scripts/faults/`） | 試験の道具 | 上げない |

参照のschema（`tickets`、`principals`など）は、試験側のホストとして残る。

### 5. 試験と故障注入（P1・P2の受入）

- 実PostgreSQLの試験（`list.pg.mjs`、`recheck.pg.mjs`、`interleave.pg.mjs`、`shadow.pg.mjs`、`bench/`）は、製品APIをimportする。件数と結果は、移す前と同じにする。
- DBなしの単体試験を足す。対象は、名前の検査、handleの形、拒否の判定、引数の検査である。
- 故障注入の一覧のうち、移したコードを書き換えるもの（I3-02aの1件、I3-03aの8件、I3-03cの9件）は、`src/`を対象に書き直す。merge前に、すべて検出されることを確かめる。
- `package:check`にentry（`cursor`、`list`）を足す。次を確かめる。
  - neutral platformで束ねられる。
  - 束に入るmoduleを限る（rootだけを使う束に、cursor・一覧のコードが入らない）。
  - gzipの予算を守る。
  - consumerの型検査が通る。

### 6. 既存ADRとの関係

- このADRがacceptedになったら、ADR-037（I3-01dで決めた形の置き場所）とADR-054（Context）の「製品APIは増やさない」を、P1・P2の部分についてだけ改める。
  - 改めた後も、ADR-037とADR-054の決定の中身は変えない。各statusの行に「置き場所の一部はADR-055で改めた」と書く。
  - proposedの間は、両ADRを変えない。
- I3-01cのPO決定（2026-12-07）も、同じ範囲で改める。

## 改め案（DOC-11、2026-12-18 PO決定）

外部レビューの指摘H-3に対する、このADRの改め案である（[DOC-11の記録](../measurements/DOC-11-list-protection.md)）。§3のP2で上げた`listPage`（I3-04b）の形を改める。2026-12-18、POは(a)〜(e)をすべて提案どおりに決めた（「POに決めてほしいこと」5〜9）。§3のP2とCompatibilityの文は、決定に合わせて改めた。PO決定1〜4は変えていない。実装はI3-04dで行う（`@accesskit/plan-kysely/list`と`@accesskit/enforcement`）。以下は、決める前の案を、比べた記録として残す。

関係するINV: INV-09（投影）、INV-10（sealed bytesだけを配送）、INV-11（判定の後の確認）、INV-12（一覧と単一の判定の一致）、INV-14（拒否はコードだけ）、INV-16（DLPのblock）。

### 問題

- **`listPage`の項目は、保護も出力のDLPも通らない。**
  - `listPage`は行ごとに`authorize`の決定を作るが、決定は返さない。返すのは、決定の`fields`で選んだ列の値を、そのまま入れたobject（`items`）である。
  - 読取りのprofile（ADR-025・026のremove・mask・block）も、出力のDLP（ADR-050）も通らない。単一の読取り（`enforceRead`）では、どちらも通る。
  - ホストは`items`から`protectRead`を呼べない。`protectRead`には、その行の決定（`AuthorizationDecision`）が要る。
- **保護で隠した項目でのfilterを止めない。** 参照ホストは、読取りのprofileの保護後の出力schema（`protectedSchemaOf`）にない項目と、固定値（`const`）の項目でのfilterを400にする（`filter_not_shown`、ADR-039）。
- **`filterKey`は、渡されたfilterの順のままで作る。** 同じ名前も2度渡せる。参照ホストは名前で並べ替え、同じ名前の2度目を400にする。

### 変えないこと

次の点は、どの案でも変えない。

- 行の判定（plan以外の行が来たら`row_refused`、INV-12）
- 確認の順（行のversionとfilter、次にepoch）と、1回だけのやり直し
- `policy_changed`
- cursorの束縛
- 1ページの文の数（最初のページ10、次のページ11）

### (a) 行を、保護と出力のDLPへどうつなぐか（決定: 提案どおり）

- **案1: 行ごとに決定を返す。**
  - `ok`のページは、`items`の代わりに、行ごとの`{ decision, source }`を返す。`source`は`protectRead`に渡す`FieldSource`である。ホストは、`listPage`の後に`protectRead`と出力のDLPを呼ぶ。
  - `listPage`の変更は小さい。
  - ただし、保護とDLPは、判定の後の確認（INV-11）の後に、transactionの外で行うことになる。単一の読取りは、保護・DLPの後に最終の検査をする（03 §2、`enforceRead`）。DLPの間に取り消しがあっても、そのページは返る。
  - 値の入った`source`を返すので、保護を呼ばずに値を出す道が残る。H-3の穴は、名前が変わるだけで閉じない。
- **案2（提案、採用）: 行を項目に変えるホストの部品（presenter）を必須にする。**
  - `ListRequest`に`presenter: { shownFields, present }`を必須で足す。`items`には、`present`が返したものだけが入る。列の値をそのまま返す道はなくなる。
  - `present({ decision, source, row })`は、各行の判定の直後、判定の後の確認の前に呼ぶ。`row`は行の位置である。
    - 返すのは`{ status: 'deliver', item }`か`{ status: 'refuse', reasonCode }`。
    - 1行でもrefuseなら、ページを拒否する（`unavailable`、`item_refused`）。拒否には行の位置とコードだけを載せ、値もIDも載せない（INV-14）。
  - 順は単一の読取りと同じになる（判定 → 保護 → DLP → 確認）。DLPの間に取り消しがあれば、確認で拒否される。
  - `source.values`には、決定の`fields`が許す項目の値だけを入れる（dualのときは、`hostReadFields`も許す項目だけ）。`projectRead`は、`source`にない項目を出さない。そのため、dualのfieldの重なりは、保護の後も保たれる。
  - 文の数は変わらない（`present`はSQLを出さない）。
  - 代わりに、DLPの間もtransactionと接続を持ち続ける。長さは、要求の締切（presenterのsignal）で限る。signalがabortしたら、ページを拒否し（`unavailable`、`aborted`）、cursorは作らない。
- **案3: `listPage`が、`CompiledProtection`と出力のDLPのscannerを直接受け取り、自分で呼ぶ。**
  - ホストの書き忘れはなくなる。
  - ただし、`@accesskit/plan-kysely`が`@accesskit/protector-json`・`@accesskit/dlp`・`@accesskit/enforcement`に依存する。§2で置き場所の理由にした「peerはKyselyと`@accesskit/core`」が崩れる。plan adapterだけを使うホストの束にも、保護のコードが入りうる。

### (b) presenterを作る部品の置き場所（(a)が案2のとき）（決定: 提案どおり）

- **案1（提案、採用）: `@accesskit/enforcement`が、presenterを作る関数を出す。**
  - 名前は、例えば`listPresenterOf({ protection, dlp, signal })`。ホストは要求ごとに作る。
  - 中身は、`enforceRead`の手順3〜3aと同じ（`draftRead`、出力のDLPの`sealWithDlp`、`sealDraft`）。`item`は`ProtectedResponse`（sealed bytes、INV-10）である。
  - `shownFields`は、`protectedSchemaOf(protection)`の項目のうち、固定値でないものである。参照ホストのfilterの規則と同じにする。
  - DLPの予算は、presenterごとに1つ持つ（(d)）。
  - 1つのdeltaで、2つのパッケージを触ることになる。どちらも0.0.0でprivateである。
- **案2: 部品は出さない。** ホストが、`@accesskit/protector-json`の`draftRead`・`sealDraft`と、自分のDLPの呼出しで組む。
  - `@accesskit/enforcement`は変えない。
  - ただし、`sealWithDlp`の中身（予算、scannerの答えの検査、redactionの受渡し）を、ホストが写すことになる。このADRのContextが退けた「写して直す」が、ここで起こる。

### (c) 保護で隠した項目でのfilter（決定: 提案どおり）

- **案1（提案、採用）: `listPage`が、filterの項目を`presenter.shownFields`と照らす。**
  - ない項目でのfilterは`unsupported`（`filter_not_shown`）にする。
  - 参照ホスト（ADR-039）と同じ規則である。profileだけで決まり、行に依らない。
  - planの`disclosedFields`の検査（`filter_not_disclosed`）は、今までどおり行う。この検査は、それに加えて行う。
- **案2: ホストの責任にする（文書だけ）。** 忘れると、返る行の有無から、隠した値が分かる。

### (d) 出力のDLPの予算の単位（決定: 提案どおり）

04 §5は、DLPのtextの合計を「64 KiB UTF-8/request」、findingsを「512/request」とする。

- **案1（提案、採用）: 1ページ（1つの要求）で1つの予算にする。**
  - 100行のページで文字列の合計が64 KiBを超えれば、そのページはblockになる（切り捨てない）。
  - 参照ホストの一覧は、今は案2の形である。揃えるのは別のdeltaにする（G1-02dでは一覧を移さない）。
- **案2: 行ごとに1つの予算にする（今の参照ホストの一覧）。**
  - 参照ホストは行ごとに`enforceRead`を呼ぶので、予算も行ごとに新しくなる。
  - 1ページで、1つの要求の上限の最大100倍までを検出器に送りうる。04 §5の「/request」から外れる。

### (e) `filterKey`（決定: 提案どおり）

- **案1（提案、採用）: 参照ホストのqueryの解釈（`parseListQuery`）と同じにする。**
  - 同じ名前のfilterを2度渡したら、`unsupported`（`filter`）にする。
  - `filterKey`は、名前で並べ替えてから作る。
  - 今のcursorとは`filterKey`の形が変わる。cursorは5分で切れ、パッケージは0.0.0でprivateである。
- **案2: 今のままにする。**
  - 順を変えた次のページの要求は、`invalid_cursor`（`filter`）になる。拒否する側に倒れるので、漏れはない。
  - 参照ホストとだけ違う。

## RV-05で改めたこと（DOC-17 R-07、R-12の5、2026-12-20）

独立レビューのP2の直し（[RV-05の記録](../measurements/RV-05-list-version.md)）。

- `listPage`は、行のversionを`String(...)`で文字列にせず、数（整数の列）だけを10進の文字列にして、それ以外は読んだまま（NULLも）authorizeに渡す。NULLのversionはauthorizeの入力の検査で`INVALID_INPUT`になり、ページは既存の`row_refused`になる（INV-12）。前は文字列`"null"`として判定し、配送していた。
- `checkListResource`は、versionの列がNULLを許せば`column_nullable:<列>`を挙げる。
- `issueCursor`は、`policyRevision`に1以上を求める（`policy.schema.json`の`minimum: 1`）。
- 公開の型、`ListPage`の理由の集合、cursorの表を作る文は変えていない。1 MiBのページ（列の大きさ）はrelease noteに書く（DOC-17）。

## Alternatives

- **試験側のまま（ADR-037の置き場所を保つ）:** ホストは写して直すことになる。写しは参照実装からずれていき、試験・割込み・故障注入はその写しに届かない。
- **すべてを一度に上げる:** 更新のロックとPAPは、ホストがepochと権限をどう持つかに依存する。ホストが1つも使っていないうちに、schemaの形を製品APIに固定することになる。
- **新しいパッケージ（例: 一覧のPostgreSQL版）にする:** installが1つ増えるが、peerと範囲はplan-kyselyと同じである。更新・outboxを上げるときに改めて決める（§2）。
- **ひな形を生成してホストに置く:** 写しと同じく、ずれていく。

## Security invariants

- **INV-11:** 判定の後の確認（行のversionとfilter、次にepoch）の順を、製品APIの1か所に置く。
  - 前提: ホストの`snapshotOf`が、同じtransactionで1文で読むこと。ここが崩れると、確認が古いsnapshotで通りうる。
  - この前提は文書にし、試験側の参照のschemaで確かめる。ホスト自身の`snapshotOf`は、ホストが確かめる（残余）。
- **INV-12:** 一覧は、行ごとの`authorize`と同じ集合にする。cursorは、tenant・主体・plan・epoch・filterに束縛する。表にはhandleのdigestだけを置く。
- **INV-14:** 拒否はコード（`reason`）だけで、値を含めない。
- **tenantの分離:** cursorの表は、RLSのtenant policyの下に置く（`checkCursorTable`→`checkRls`）。

## Compatibility

- `@accesskit/plan-kysely`は0.0.0でprivateである。rootの公開APIは変えず、subpathを足す。
- 試験側の参照実装は、移した部分を製品APIのimportに置き換える。
- SQLiteの参照ホスト（`examples/reference-host`）は変えない。
- DOC-11の決定で、`listPage`の`ListRequest`にpresenterが必須で加わり、`items`はpresenterの結果になる（I3-04d）。`filterKey`の形が変わるので、それ以前に作ったcursorは`invalid_cursor`（`filter`）になる。0.0.0でprivate、外部の利用者はない。

## Verification evidence

- P1: [I3-04aの記録](../measurements/I3-04a-cursor-store.md)。cursorの共有storeを`@accesskit/plan-kysely/cursor`に上げた。既存の実PostgreSQLの試験は製品APIの上で同じに通り、試験を足した（DBなし6件、実PostgreSQL 2件）。欠陥注入は18件中18件を検出した。neutral platformで束ねられる（`package:check`）。乱数は`src/cursor.ts`の`crypto.getRandomValues`だけを、pure packageの規則の例外にした（`check:boundaries`の`secureRandomIn`）。
- P2: [I3-04bの記録](../measurements/I3-04b-list.md)。判定の後の確認と一覧の1ページ（batched）を`@accesskit/plan-kysely/list`に上げた。既存の実PostgreSQLの試験（一覧、確認、割込み、shadow）は製品APIの上で同じに通り、試験を足した（DBなし8件、実PostgreSQL 2件。ホストが名付けた表での一覧を含む）。欠陥注入は、新しい16件と、`src/list.ts`に書き直した一覧（I3-03c 8件、I3-03a 12件、I3-02a 19件）のすべてを検出した。§5のI3-03cの「9件」は8件の数え違いである。
- P3: 範囲と置き場所は[ADR-057](ADR-057-promoting-postgresql-outbox.md)で決めた（accepted、2026-12-16。outboxの配送だけを`@accesskit/audit-kysely`に上げる。receiptと観測の集計は§4の見直しの時のまま）。実装は[I3-04cの記録](../measurements/I3-04c-outbox.md)（欠陥注入27/27）。

- DOC-11の改め（H-3）: [I3-04dの記録](../measurements/I3-04d-list-presenter.md)。`listPage`はpresenterを必須にし、各行を判定の直後・確認の前にpresenterに通す。項目はpresenterの答えだけになった。`@accesskit/enforcement`の`listPresenterOf`は、`enforceRead`と同じ保護・出力のDLP・封をし、DLPの予算は要求ごとに1つ。filterは`filter_not_shown`と名前の重複を拒否し、`filterKey`は名前順。実PostgreSQLで、各項目がその行の`enforceRead`と同じbytesであること、DLPの最中の取り消しで古い判定が返らないこと、ページで予算を共有することを確かめた。欠陥注入は25件中25件を検出した。

移す元の性質の証拠は、[I3-01d](../measurements/I3-01d-list-cursor-index.md)、[I3-03a](../measurements/I3-03a-interleaving.md)、[I3-03b](../measurements/I3-03b-fault-runner.md)、[I3-03c](../measurements/I3-03c-recheck.md)の記録にある。

## Rollback

- acceptedになる前は、何も変わらない。
- P1・P2の後なら、subpathを外し、試験側の参照実装に戻す（0.0.0でprivate、外部の利用者なし）。

## POに決めてほしいこと

2026-12-16のPO決定: 次の4つとも、提案どおりにした（acceptedにした）。


1. このADRの採否（上げる条件、P1・P2、上げないもの）
2. 置き場所: `@accesskit/plan-kysely`のsubpathにするか、新しいパッケージにするか
3. `per_row`を試験側に残すこと
4. P3の候補（receiptとoutbox、観測の集計）を、P1・P2の後に改めて決めること

2026-12-18のPO決定（DOC-11、外部レビューH-3）: 5〜9はすべて提案どおり。

5. (a) 行と保護・出力のDLPのつなぎ方: 案1（行ごとに決定を返す）、案2（presenterを必須にする。提案）、案3（`listPage`が保護とDLPを直接呼ぶ）のどれにするか
6. (b) presenterを作る部品を`@accesskit/enforcement`が出すか（提案）、ホストが組むか
7. (c) 保護で隠した項目でのfilterを、`listPage`が拒否するか（提案）、ホストの責任にするか
8. (d) 出力のDLPの予算を、1ページで1つにするか（提案）、行ごとにするか
9. (e) `filterKey`を参照ホストと同じにするか（提案）、今のままにするか
