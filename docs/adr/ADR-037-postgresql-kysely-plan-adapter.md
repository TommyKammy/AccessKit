# ADR-037 | 一覧planのPostgreSQL・Kysely adapterとRLS併用の規則

- Status: accepted（DOC-02、2026-12-16 PO決定）。一覧の部分: I3-01a、更新のTOCTOU・RLSの部分: I3-01b、receipt・outbox・PAPの部分: I3-01c、cursorの共有store・N+1・indexと統計・10万行の計測: I3-01d、いずれも2026-12-07。起案はDOC-01（2026-12-05、draft）。置き場所（I3-01c・I3-01dの「製品APIは増やさない」）は、cursorの共有storeと、判定の後の確認・一覧の1ページについてだけ、ADR-055（accepted、2026-12-16）で改めた
- Date: 2026-12-05
- Owner: PO（G0-05 D9。体制ができたら見直す）
- 関係: ADR-007（限定query plan）、ADR-016（二層のepoch）、ADR-002（pure core）、03 §5、ADR-033

## Context

企業向けの本番アプリはPostgreSQLを第一標準とし、データ永続化へのアクセスにはKyselyを使う。I1の参照ホストは`node:sqlite`である。CASLの上流クエリ生成（`@casl/prisma`等）はKyselyに対応していないため、一覧のplanはAccessKit自身のplan（ADR-007）をDBへ適用する必要がある。PostgreSQLではRLSを併用する場合がある。

## Decision（案）

- coreの`planAccess`はDBに依存しない型付きのplanを返す。KyselyやSQLを知らない（ADR-002）。
- PostgreSQL・Kyselyへの適用は、coreの外のadapterに置く。識別子は登録表から、値はparameter bindで渡し、任意SQL文字列を受けない。対応できないplanは一覧を拒否する。
- adapterの置き場所（参照ホスト内か、別パッケージか）は、既存業務ホストへの適用（I3-02）で必要な範囲を見て決める。別パッケージにする場合はKyselyをそのパッケージだけの依存にする。
  - **I3-01a（PO決定、2026-12-07）:** 別パッケージ`@accesskit/plan-kysely`（private、publishしない）にする。I3-02の既存業務ホストはこのリポジトリの外から使うため。
- RLSを併用しても、アプリ側の認可（`authorize`とplan）を省略しない。

### I3-01aで決めた形（提案）

- **依存:** Kyselyは**peer**（ホストのKyselyのinstanceを使う。2つ目のinstanceを持たない）。coreは型だけのpeer。PostgreSQLのdriver（`pg`）は試験だけで使い、パッケージの依存にしない。
- **型の検査:** Kyselyの型定義は`AbortSignal`・`Blob`・`File`を名指しする。このパッケージだけ`lib`に`dom`を加える（`check-boundaries`の`allowedLibs`）。ソースのimportの制限は他のpure packageと同じ。consumerの型の検査も、このパッケージだけ`lib: dom`の別の設定で行う（ホストはlib domかNodeの型を持つ）。
- **API:** `whereOf(plan, mapping)`（Kyselyの式）、`pageOf(query, plan, mapping, { filters, after, limit, host })`（ホストのselectに、条件・ORDER BY・LIMITを足す）、`attributesOf(row, mapping)`（行からsnapshotの属性への変換）、`checkMapping(db, table, mapping)`（起動時の前提の確認）。
- **mapping:** 属性ごとに、列名・catalogの型・**PostgreSQLの列の型**（string: `text`・`varchar`、integer: `bigint`・`integer`・`smallint`、boolean: `boolean`）を持つ。他の型（`numeric`、`json`など）は`unsupported`。列名は`^[a-z_][a-z0-9_]{0,62}$`で、Kyselyが引用符で囲む。
- **条件の形（SQLiteのadapterとの違い）:** PostgreSQLは列の型を持つので、行ごとの`typeof`は要らない。妥当性は、`bigint`の列が安全な整数の範囲にあること、文字列の列が2,048 UTF-8 bytes以下であることだけになる（textはNULを持てない。integer・smallint・booleanはどの値も妥当）。
- **比較と並び:** 文字列は`COLLATE "C"`で比べ、並べる（UTF-8のbyte順、byteの一致）。列が非決定的なcollation（ICUの大文字小文字を区別しない物など）を持っても、`=`がbyteの一致になる。値は型を明示したparameter（`cast($n as text|bigint|boolean)`）。整数は常に`bigint`のparameterなので、`integer`の列でint4を超える値と比べても、queryは失敗せず「等しくない」になる。
- **ホストの条件:** 括弧で包んでANDする（`a or b`が周りの条件に結び付かない）。
- **そのまま届かない文字列:** planの値・tenant・filterの値・位置の文字列が孤立したsurrogateかNULを含めば`unsupported`。driverはUTF-8で送るので、孤立したsurrogateはU+FFFDに置き換わり、DBとauthorizeで比べる文字列が違ってしまう。NULはtextのparameterに入らず、queryが失敗する（PR #37のレビュー）。
- **mappingとcatalog:** mappingの属性はplanのcatalog（`plan.attributes`）の中に限る。catalogにない属性があれば`unsupported`。`attributesOf`はその属性をsnapshotに入れ、authorizeは登録されていない属性に`INVALID_INPUT`と答えるので、一覧の許可にしない（PR #37のレビュー）。
- **`checkMapping`の前提:** サーバーのencodingがUTF8（driverが返す文字列が保存された文字列と同じ）、mappingの各列が宣言した型で存在する。違えば一覧のrouteを拒否する（ホストの責任）。
- **cursor:** adapterはkeysetの位置（`after`）だけを扱う。opaque cursor（scope・epoch・期限: ADR-039）の符号化はホストの物のまま。

### I3-01bで決めた形（提案）

- **置き場所（PO決定、2026-12-07）:** RLSの起動時の確認`checkRls`と、contextの設定`withAuthzContext`は`@accesskit/plan-kysely`の製品API。更新transactionはホストの表に依存するので、試験側の参照実装（`packages/plan-kysely/test/pg-host.mjs`）にする。I3-02はその形に従う。
- **更新のTOCTOU: 行ロック。** 更新transaction（READ COMMITTED）は、何かを読む前に、合成epochを持つ主体とtenantの行を`FOR SHARE`でロックし、別の文でsnapshotを読んでepochを比べる。失効は、同じtransactionでその行を書く（triggerがepochを進める）ので、FOR SHAREと衝突し、DBが失効と更新の順序を一意にする。ticketは`FOR UPDATE`で読み、versionで守る。versionのCASだけでは、再確認とCOMMITの間の失効を順序付けられないので採らない。
- **アプリのロール:** NOSUPERUSER・NOBYPASSRLSで、表を所有しない。業務の表の書込みは、一般の更新の列だけに列単位で許す。FOR SHAREに要るUPDATE権限は、epochの列だけに許す（triggerが増やす方向にしか変えさせない）。
- **RLS:** policyはtenantの列をcontextの設定（例: `current_setting('accesskit.tenant_id', true)`）と比べ、USINGとWITH CHECKを持つ。contextは`set_config(…, true)`でtransactionの中だけに置く（接続の再利用で漏れない）。`checkRls`は、superuser、BYPASSRLS、所有者の権限（継承を含む）でFORCEのない表、RLSのない表、policyのない表を報告し、ホストはどれかがあればrouteを拒否する。
- **RLSとアプリ側の認可:** AND。RLSだけでは`authorize`が拒否する行も見えるので、planと`authorize`を省略しない。

### I3-01cで決めた形（提案）

- **置き場所（PO決定、2026-12-07）:** 製品APIは増やさない。receipt・outbox・PAPはどれもホストの表に依存するので、I3-01bと同じく試験側の参照実装（`pg-host.mjs`の更新transaction、`pg-outbox.mjs`、`pg-pap.mjs`）にする。I3-02はその形に従う。
- **receipt（ADR-041のPostgreSQL版）:** SQLiteの`BEGIN IMMEDIATE`のような、DB全体の書込みの直列化はない。
  - 同じoperationの2つの実行が同じticketに来たら、ticketの`FOR UPDATE`で順序が付く。receiptの確認はそのロックの後に行う（別の文なので、先の実行のreceiptが見える）。後の実行はreceiptから答える。
  - 同じoperation IDが別のticketに来た場合（内容が違う）は、確認どうしに順序がない。receiptの主キー(tenant, 主体, operationId)が最終の裁定になる。後のINSERTは先のtransactionを待ち、そのcommitで`unique_violation`になる。transactionは全体がrollbackし（業務の変更とeventも）、commit済みのreceiptから答える（同じ内容は`duplicate`、違えば`operation_conflict`）。
  - eventとreceiptは、業務の変更と同じtransactionで書く（INV-15）。どちらかが書けなければ全体がrollbackする。
- **outboxの取得（ADR-043のPostgreSQL版）:** 1つのUPDATEで取得する。WHEREは`event_id = (select … where <期限が来た> order by created_at, event_id limit 1 for update skip locked)`。attemptsを1つ増やし、leaseを付ける。
  - 複数のworkerが同時に取得しても、各eventは1回だけ取得される。別のworkerが取得中のeventは待たずに飛ばす。
  - 時刻はDBの時計（`clock_timestamp()`）を使う。workerの時計がずれても、leaseを奪うことも、持ち続けることもできない。
  - 記録の条件はSQLiteのホストと同じ。配送済みは、eventが未完了であることだけを条件にする（送ったので）。retry・dead letter・解放は、さらに取得時のattemptsも条件にする（leaseが切れて取り直されたら`claim_lost`）。
  - workerのロールは、eventを読み、配送の状態の列だけを変える。
- **PAP（ADR-042のPostgreSQL版）:**
  - **有効化:** tenantの行を`FOR NO KEY UPDATE`でロックしてから、期待するrevisionと比べる（CAS）。UPDATEも同じ条件で守り、同じ文でtenant policy epochを進める（triggerが強制）。
    - 同じrevisionを期待する有効化のうち、確定するのは1つで、他は`conflict`。
    - 更新は同じ行を`FOR SHARE`で持つので、有効化は途中の更新を待つ。その後の更新は新しいepochを読み、`stale`。
    - `FOR NO KEY UPDATE`は外部キーの`FOR KEY SHARE`と衝突しない。tenantを参照するINSERT（receipt、event）は、有効化を待たない。
  - **公開:** 同じpolicyの公開者を、transactionの間だけのadvisory lock（tenantとpolicy IDのhash）で直列化する。READ COMMITTEDの「max(revision)を読んでINSERT」だけでは、未commitの行が互いに見えない。その結果、revision 3の後にrevision 2がcommitされうる。advisory lockはtenantの行に触れないので、公開は更新を待たず、更新も公開を待たない（公開は判定を変えない）。revisionが既存のどれよりも大きいことは、triggerでも確かめる。
  - **権限:** 主体の行とPAPの権限の行を`FOR SHARE`でロックしてから読む。失効（権限の行の削除、主体のepochの前進）が途中なら、操作はそのCOMMITを待ち、`denied`になる。
- **ロックの順序:** どのtransactionも、主体（と権限）の行、tenantの行（または公開のadvisory lock）、業務の行の順にロックを取る。

### I3-01dで決めた形（提案）

- **置き場所（I3-01cのPO決定と同じ）:** 製品APIは増やさない。cursorのstore、一覧の1ページ、indexと統計はホストの表に依存するので、試験側の参照実装（`pg-cursor.mjs`、`pg-list.mjs`）にする。I3-02はその形に従う。
- **cursorの共有store（ADR-039のPostgreSQL版）:** 記録は表の行にする。ホストのどのprocessも同じcursorを続けられる。
  - 表はhandleを持たず、そのSHA-256だけを主キーにする。表を読める者（backup、replica、運用者）も、cursorを使えない。
  - 束縛する項目と拒否の理由・消す条件は、SQLiteのホストと同じ。期限はDBの時計で決める。
  - 表にtenantのRLS policyを置き、確認はセッションのtenantで行う。別のtenantのhandleは見つからず、未知のhandleと同じ400になる（記録は残る）。
  - 大きさは主体ごとに限る（既定100件、古いものから消す）。SQLiteのホストの全体の上限（`maxCursors`）を共有storeに置くと、1人の主体のcursorが他の主体のcursorを押し出せる。発行のたびに、そのtenantの期限切れを一定数消す。全tenantの掃除は保守の役割（`sweepExpired`）。
- **一覧の1ページ（N+1、I1-08e §3.4）:** planの句で行そのものを読み、その1回の読取りから各行を`authorize`で判定する（batched）。ページ全体を1つのREAD COMMITTEDのtransactionで行う。
  - 行の後にページの確認をする（03 §4）。ページの行を1文でまとめて読み直して判定したversionとfilterのままかを確かめ、主体のepochも読み直す。違えばページを作り直す（1回、その後は`unavailable`）。
  - 1ページの文は、ページの大きさによらず一定（BEGIN・COMMIT、cursorの確認と発行を含めて、最初のページ10、次のページ11）。SQLiteのホストの形（IDを読み、行ごとにloadと最終確認、ページで読み直す: 1 + 3×行）は、実PostgreSQLの10万行で、p95が初期の予算（100 ms）を超えた（[I3-01dの記録](../measurements/I3-01d-list-cursor-index.md) §5）。
  - READ COMMITTEDでは、行を読んだ後に、別のtransactionがページの行の変更をcommitできる（例: ticketを閉じると、versionは進むが、どのepochも進まない）。行の後の確認が、versionとepochの両方でそれを捕まえる（PR #42のレビュー）。
  - policyは、それを読んだ時のtenant policy epochと一緒に渡す。tenantのepochが違えば（ページの途中の有効化を含む）、ページを拒否し、同じpolicyで作り直さない。ホストはpolicyを読み直して頼み直す（PR #42のレビュー）。主体のepochだけが違えば、1回作り直す。
- **indexと統計:** 句は文字列を`COLLATE "C"`で比べ、並べる。
  - データベースのcollation（例: C.UTF-8）の主キーは、この比較と並びに使われない。一覧のindexは`COLLATE "C"`で宣言する。tenantとIDの物、`eqPrincipalId`で比べる属性はtenant・その列・IDの物（ADR-047 §2）。
  - indexだけでは足りない。句は`authorize`と一致させるための長さの確認（`octet_length`）を持つ。PostgreSQLはこの式の分布を知らず、範囲を0.5%と見積もる。そのため、密な一覧でもindexを使わず、tenantの全行を読んで並べる。IDと、mappingの各文字列の列の`octet_length`に、式の統計（`CREATE STATISTICS … ON (octet_length(col))`、PostgreSQL 14以降）を置く。ホストの起動時の確認（`checkMapping`）は、indexと統計を確かめない（ホストの責任）。

### I3-01の受入条件

- 単体認可と一覧の意味論の一致を、実PostgreSQLの取得結果で確かめる（ADR-007の追加条件: NULL、属性欠落、mandatory deny、COUNT、ページング、cursor、未対応条件）。
- 失効の有効時点と更新のTOCTOU（ADR-016の追加条件）を、PostgreSQLの行ロックまたは認可版のCASで確かめる。
- RLSを使う場合: 接続ロールがBYPASSRLSを持たないこと、テーブル所有者がRLSを回避しないこと（必要ならFORCE ROW LEVEL SECURITY）、認可コンテキストをtransaction内に限って設定し接続の再利用で漏れないこと、を試験する。
- 依存の追加（Kysely、PostgreSQLのdriver）はADR-019に従う。

## Alternatives

- Kyselyをcoreに入れる: pure coreの境界（ADR-002）を破る。却下。
- 一覧を後フィルタにする: 件数・cursorから漏れる（ADR-007）。却下。
- RLSだけに頼る: 接続ロール・所有者・contextの設定誤りで全件が見える。却下。

## Security invariants

INV-11、INV-12、INV-15

## Compatibility

coreの契約は変えない（planの型はADR-007・I1-02で定める）。

## Verification evidence

- [I3-01aの記録](../measurements/I3-01a-plan-kysely.md): 実PostgreSQL 17.12で、単体認可と一覧の一致（NULL、属性の欠落、mandatory deny、COUNT、ページングの先頭、keysetのページとfilter、未対応の条件）を、型の違う2つの表で確かめた。欠陥注入9件はすべて検出。
- [I3-01bの記録](../measurements/I3-01b-toctou-rls.md): 実PostgreSQL 17.12で、判定の後の失効（4種）・途中の失効・途中の更新・I10・同じticketの更新・lock_timeoutを、2つの接続で順序を作って確かめた。RLSの回避の経路を`checkRls`が報告し、その回避が実際に起きること、contextが接続の再利用で残らないこと、RLSとplanのANDを確かめた。欠陥注入10件はすべて検出。

- [I3-01dの記録](../measurements/I3-01d-list-cursor-index.md): 実PostgreSQL 17.12で、cursorの共有store（複数のpool、拒否、digestだけの保存、主体ごとの上限）、一覧の1ページ（batchedとper_rowが同じページ、途中の失効）、`COLLATE "C"`のindexと長さの確認の統計を確かめた。10万行の計測で、batchedのp95は最大8.9 ms、per_rowは118〜133 ms。

## Rollback

adapterを外し、参照ホストのSQLite経路に戻す。
