# ADR-032 | 参照ホストの主体snapshotは、ホストのDBからtenantごとに1文で作り、epochはDBが進める。保存値からsnapshotへの変換規則

- Status: accepted（DOC-02、2026-12-16 PO決定）。起案: I1-01、2026-12-05
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-006（ホストが事実の源）、ADR-013（未知入力）、ADR-014（principal IDの名前空間）、ADR-016（epochの二層化）、ADR-023（allow以外は同じ404）、contracts/11 §1（`PrincipalSnapshot`・`ResourceSnapshot`）、I0-01の引継ぎ #3・#7、12 INV-02・05・06・07・11

## Context

I1-01の受入はI01（実DBでtenant分離。別tenantの行も、その存在も開示しない）である。I0の参照ホストには、次の3つの不足があった。

- **主体のディレクトリがメモリ上にある:** 主体は1つのtenantにしか属さず、roleもtenantに結び付いていなかった。複数のtenantに属する主体と、tenantごとに違うroleを試せなかった。epochもアプリのコードが進めていた。書込みの経路が増えると、進め忘れが起き得る。
- **保存値からsnapshotへの変換規則が、文書になっていない（I0-01 #3）:** SQLiteにはbooleanがない。INTEGERは64 bitである。NULLの扱いも決まっていない。どれもfail closedだが、ホストによって拒否の範囲が変わる。
- **別tenantの行を試す相手がいない:** policyのあるtenantが1つだけだった。別tenantの行は、どれも404になる。404の理由が「policyがない」のか「行を読まない」のか、区別できなかった。

## Decision（提案）

### 1. ディレクトリはホストのDBに置き、snapshotはtenantごとに1文で作る

**表:** `tenants`、`principals`、`memberships`、`role_assignments`を、ticketと同じSQLiteのDBに置く。

**snapshotの作り方:**

- `PrincipalSnapshot`は、常に1つのtenantについて作る。中身は次のとおりである。
  - そのtenantでのmembership（`membershipActive`）
  - そのtenantでのrole
  - 主体の`kind`・`active`
  - 合成したepoch
- 1つのSELECT文で読む。そのため、roleとflagとepochは、同じcommit済みの状態から来る。

**membershipがないとき:** そのtenantにmembershipがなければ、snapshotもepochもない。

- loginでsessionを作れない。
- 実行中なら、`refreshPrincipal`がsnapshotを返さない（拒否になる）。
- 別tenantのmembershipを代わりに使うことはない。

### 2. sessionはloginのときに1つのtenantに束縛する

- requestはtenantを指定しない。tenantは、sessionから決まる。
- ticketは`(tenant_id, id)`で引く。IDは、tenantの中でだけ一意である。
- 別tenantの行は、SQLで読まない。そのため、存在しないIDと同じ応答になる。状態、本文の鍵、ヘッダー、ログのevidence（`refused`・`load`・`NOT_FOUND`、判定なし）が、すべて同じである。

### 3. epochはDBが進める（ADR-016）

**合成:** `t<tenant policy epoch>.p<principal epoch>`。

**triggerで進める:** 主体の次の変更は、同じ文の中で、DBのtriggerが主体のepochを1つ進める。

- `kind`・`active`の変更
- membershipの追加・`active`の変更
- roleの追加・削除

アプリのどの書込みの経路でも、進め忘れが起きない。

**ABAを防ぐ:**

- epochは減らせない（principalも、tenantのpolicy epochも）。
- 主体とmembershipは削除せず、無効にする。tenantも削除しない。
- 主体とmembershipの主キーの列は変えられない。roleは追加か削除だけである。
- tenant・主体・membershipの行は、1つのキーにつき1回だけ挿入する。`INSERT OR REPLACE`・`REPLACE INTO`・UPSERTは、DBの`BEFORE INSERT`のtriggerが拒否する。変更は必ずUPDATEで行う（PR #18のレビュー。下の注）。

**REPLACEの注:** SQLiteのREPLACEは、既存の行を削除してから新しい行を挿入する。UPDATEのtriggerは動かないので、主体を無効にしてもepochが進まず、tenantのpolicy epochは戻せてしまう。削除を拒否するtriggerも、`recursive_triggers`が無効な接続（SQLiteの既定）では動かない。挿入を1回に限るtriggerは接続の設定に依存しないので、外部の管理ツールから書いても効く。参照ホストの書込みの接続は、多重防御として`recursive_triggers`も有効にする。

そのため、一度使ったepochの値が、別の状態に再び使われることはない。

**主体のepochは、tenantをまたいで1つ:** あるtenantでroleを変えると、同じ主体の別のtenantのsessionも、次のrequestで1回だけ取り直す（答えは変わらない）。無関係な主体のepochは変わらない（I10の粒度）。

### 4. 保存値からsnapshotへの変換規則

| 保存値 | snapshot | 規則に合わない値 |
|---|---|---|
| boolean（`restricted`、`active`、`membershipActive`）: INTEGER 0/1、`CHECK` | `true`・`false` | ticketの属性は、値をそのまま渡す（`INVALID_INPUT`）。主体はsnapshotを作らない |
| 整数（`priority`など）: `readBigInts`で読む | 安全な整数の範囲ならnumber | 範囲外はBigIntのまま渡す（`INVALID_INPUT`）。読込みで例外にしない |
| NULLの属性 | **キーを入れない（欠落）** | 候補のruleがその属性を使えば`INVALID_INPUT`（INV-05）。使わなければ判定に影響しない |
| `version`: INTEGER | 10進の文字列 | — |
| role | tenantごと、名前の順、重複なし | 未登録のroleもそのまま渡す（coreが無視する。INV-07） |
| epoch: INTEGER | `t<n>.p<m>` | — |
| 文字列 | `STRICT`でTEXTに限る | NUL byteを含む値は、BigIntの値として渡す（`INVALID_INPUT`）。NULの有無はSQLiteが保存のbytesで判定し、lookupの結果に付ける（I1-02、PR #20のレビュー。下の注） |

- **NUL byteを含む文字列を不正にする理由（I1-02）:** SQLiteの読込みは版によって違い、NULで切る実装と全体を返す実装がある。SQLの比較は全bytesで行う。そのため、同じ値を単体の経路と一覧のSQLで同じに比べられない。両方で不正にそろえる（ADR-038 §4）。
- **NULLを欠落にする理由:** `null`の値として渡すと、すべての判定が順位1で`INVALID_INPUT`になる。その属性を使わないruleでも、その行は読めなくなる。I0-01の提案どおり、欠落にそろえる。
- **principal ID:** 種別をまたいで1つの表、1つの主キーである（ADR-014、INV-06）。

## Alternatives

- **複数の文を、読取りtransactionで読む:** 1文と同じ結果になる。ただし、コードが増え、transactionの範囲を誤る余地がある。1文にした。
- **epochをmembershipごとに持つ:** あるtenantの変更が、別のtenantのsessionを取り直させない。ADR-016は「principal epoch」を定める。複数tenantの主体の変更はまれで、取り直しは1回だけである。採らない。I1-04の計測で見直す。
- **epochをアプリのコードで進める（I0）:** 書込みの経路を足したときに進め忘れると、古いsnapshotが現在のものとして通る（INV-11）。DBに任せた。
- **主体・membershipを物理削除し、epochを別の表で持つ:** 削除と再作成で、epochが同じ値に戻らないことを保証する仕組みが要る。無効化だけにした。
- **NULLを`null`として渡す:** 上の理由で採らない。
- **requestでtenantを指定する（`/v1/tenants/:tenant/...`）:** routeのtenantとsessionのtenantを照合する処理が増える。I1ではsessionに束縛した。G1の認証で見直す。

## Security invariants

- **INV-02:** ticketの検索は、sessionのtenantで絞る。別tenantの行は読まず、存在しないIDと区別できない。coreもtenantを照合する（多重防御）。
- **INV-11:** 主体の変更は、DBのtriggerで同じ文の中でepochを進める。epochは戻らない。古いsnapshotは、必ず`STALE_CONTEXT`になる。
- **INV-05・INV-07:** NULLは欠落、未登録のroleはそのまま渡す。判定はcoreの規則による。
- **INV-06:** principal IDは種別をまたいで一意である。

脅威はS01（他tenantのresource ID・roleを指定する）である。

## Compatibility

- **製品packageと契約:** 変えない。
- **参照ホストのAPI:**
  - `createDatabase(path, { tickets, tenants, principals })`
  - `openDirectory(path)`。`snapshotOf(id, tenantId)`・`currentAccessEpoch(id, tenantId)`・`createSession(id, tenantId?)`のように、tenantを取る形にした。
  - `principalRecords`: I0の1-tenantの主体の形から変換する。
- **参照ホストの期限のtimer:** 応答が終わったら解除するようにした（E1-04の引継ぎ）。

## Verification evidence

I1-01（`docs/measurements/I1-01-reference-sqlite-host.md`）:

- tenant分離の試験（2つのpolicy tenantと、policyのないtenant。tenantごとにroleの違う主体。tenantをまたいで同じID）。
- DBの規則の試験（triggerと制約）。REPLACE・UPSERT・tenantの削除を、参照ホストの接続とSQLiteの既定の接続の両方で拒否し、状態が変わらないことの試験（PR #18のレビュー）。
- directoryの性質試験（モデルとの照合、epochの移動、失敗の原子性）。
- 欠陥注入。

## Rollback

参照ホストだけの変更である。I0のメモリ上のディレクトリに戻すことはできるが、I01の試験は通らなくなる。
