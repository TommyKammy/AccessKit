# I3-01a | 一覧planのPostgreSQL・Kysely adapter

- 実施日: 2026-12-07 JST
- ブランチ: `i3/01a-plan-kysely`（main `33ed8bc`の上）
- 位置付け: I3-01を3つのdeltaに分けた1つ目（PO決定、2026-12-07）。
  - I3-01a（この記録）: 一覧のadapterと、実PostgreSQLでの単体認可との一致。
  - I3-01b: 更新のTOCTOU・失効と、RLSの規則。
  - I3-01c: receiptの一意性、有効化のCAS、outboxのlease、cursorの共有store、N+1（I1-08e §8 #3）。
- 受入: ADR-037の「I3-01の受入条件」のうち一覧の部分。単体認可と一覧の意味論の一致を、実PostgreSQLの取得結果で確かめる（ADR-007の追加条件: NULL、属性の欠落、mandatory deny、COUNT、ページング、cursor、未対応の条件）。依存はADR-019に従う
- 関係: ADR-002、ADR-007、ADR-019、ADR-037（proposedへ更新）、ADR-038、ADR-039、03 §5、INV-05、INV-12
- 環境:
  - Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3。
  - Kysely 0.29.9、pg 8.23.1（試験だけ）。
  - Docker Engine 28.4.0（linux/arm64）、PostgreSQL 17.12（公式イメージ）。

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/plan-kysely`（新規、private） | `src/index.ts`: `whereOf`、`pageOf`、`attributesOf`、`checkMapping`。§3 |
| `packages/plan-kysely/test/plan-kysely.test.mjs`（新規、5件） | DBなしの試験（`pnpm test`の対象）。Kyselyのコンパイラで条件の文を作り、parameter・未対応の答え・`attributesOf`の変換を確かめる |
| `packages/plan-kysely/test/equivalence.pg.mjs`（新規、8件） | 実PostgreSQLでの試験（§4）。`pnpm test`の対象外（ファイル名が`*.test.mjs`ではない） |
| `packages/plan-kysely/test/run-postgres.mjs`（新規） | 使い捨てのPostgreSQLコンテナを起動し、試験を走らせ、必ず消す（§2） |
| ルートの`package.json` | `test:postgres`（`tsc -b && node packages/plan-kysely/test/run-postgres.mjs`）。devDependencyに`@accesskit/plan-kysely` |
| 配線 | ルートの`tsconfig.json`の参照、lockfile |
| `scripts/check-boundaries.mjs` | plan-kyselyの規則（pure、許す依存は`@accesskit/core`・`kysely`）。規則ごとの`allowedLibs`を追加し、plan-kyselyだけ`dom`を許す（§3.2） |
| `scripts/package-check.mjs` | plan-kyselyのtarballの検査（peerは`@accesskit/core`・`kysely`、runtimeのpeerは`kysely`）。consumerにKyselyを入れる（`CONSUMER_PEERS`）。consumerの別の型検査（`tsconfig.plan-kysely.json`）。bundle `plan-kysely` |
| `test/consumer/app.mjs` | exportの一覧、deep importの拒否、adapterのKyselyがconsumerのKyselyと同じ実体であること、インストールしたcoreのplanからPostgreSQLの文を作ること |
| `test/consumer/plan-kysely.ts`・`tsconfig.plan-kysely.json`（新規） | consumerでの型の検査（`lib: dom`の設定。`app.ts`は変えない） |
| ADR | ADR-037をdraftからproposedへ（一覧の部分）。READMEを更新 |

core・provider-casl・protector-json・enforcement・audit・dlp・参照ホストは変えていない。

## 2. 依存とイメージ

### 2.1 npmの依存（2026-12-07、POの指示により公式registryから取得）

| パッケージ | 版 | 公開日 | license | 保守者 | 置き場所 |
|---|---|---|---|---|---|
| `kysely` | 0.29.9 | 2026-11-12 | MIT | 2 | plan-kyselyのpeerDependencyとdevDependency |
| `pg` | 8.23.1 | 2026-09-30 | MIT | 1 | plan-kyselyのdevDependency（試験だけ） |
| `pg`の依存（13個） | — | 2017-11-14〜2026-09-30 | MIT 11、ISC 2（`pg-int8`、`split2`） | 1〜4 | 同上 |

- `pg`の依存は次の13個である。
  - `pg-cloudflare` 1.4.1、`pg-connection-string` 2.14.1、`pg-int8` 1.0.1、`pg-pool` 3.14.0、`pg-protocol` 1.16.1、`pg-types` 2.2.0、`pgpass` 1.0.5。
  - `postgres-array` 2.0.0、`postgres-bytea` 1.0.1、`postgres-date` 1.0.7、`postgres-interval` 1.2.0、`split2` 4.2.0、`xtend` 4.0.2。
- **14日の規則:** 15個とも公開から14日以上（`minimumReleaseAge: 20160`）。Kyselyの最新の0.28.20（0.28系）・0.29.9は、どちらも2026-11-12公開。distのlatestの0.29.9を選んだ。
- **install時のscript:** 15個とも`preinstall`・`install`・`postinstall`・`prepare`を持たない。`pg-native`（peer、任意）は入れていない。
- **integrity:** lockfileのintegrityは、15個ともregistryの`dist.integrity`と一致した。
- **advisory:** `pnpm audit`（ワークスペース全体）は、既知の脆弱性0件。
- **SBOM:**
  - `pnpm sbom --sbom-format cyclonedx --filter @accesskit/plan-kysely --prod`で、CycloneDX 1.7、componentは0個。Kyselyはpeerで、prodの依存がないため。
  - devを含めると16個（上の15個と`@accesskit/core`）。
  - ファイルはコミットしていない。
- **単一保守者:** `pg`とその依存の多く。`pg`は試験のdriverで、製品パッケージの依存ではない（ホストが自分のdriverを選ぶ）。

### 2.2 PostgreSQLのイメージ

- 手元にあった公式イメージを使い、新しく取得していない（`docker run --pull never`）。
- digestはmulti-archのindex。

| イメージ | 版 | index digest | 作成日 | 土台 | license |
|---|---|---|---|---|---|
| `postgres` | 17（`PG_VERSION=17.12-1.pgdg13+1`） | `sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9` | 2026-11-24 | Debian 13、arm64 | PostgreSQL License（イメージの構成はMIT） |

- **脆弱性:** scanは実行していない（scannerは外部サービスへの接続が要るため）。
- **実行:** `run-postgres.mjs`は、コンテナを次の条件で起動する。
  - DBはtmpfs、portは`127.0.0.1::5432`（loopbackのアドレス、一時的な番号）。`docker port`の答えが`127.0.0.1:<port>`であることを確かめる。
  - passwordは実行ごとに`crypto.randomBytes`で作る。子processの環境にだけ置き、ファイルにも出力にも出さない（`docker run`には名前だけを渡す）。
  - 所有のlabelは`org.accesskit.owner=i3-01a`。initdbは`--encoding=UTF8 --locale=C.UTF-8`。
  - 成功・失敗にかかわらず、終わったら`docker rm --force --volumes`で消す（`--keep`を除く）。
  - 実行の後、このlabelのコンテナは0だった（欠陥注入の9回を含む）。
- **ネットワーク:** コンテナは既定のbridgeにいて、外へ出られる。PostgreSQLのサーバーは外へ接続しない。外への通信は計測していない。

## 3. 設計（ADR-037に記録）

### 3.1 条件

`plan-sql.mjs`（SQLite）と同じ集合を、PostgreSQLの型に合わせて作る。

| 部分 | SQLite（I1-02） | PostgreSQL（この版） |
|---|---|---|
| tenant | `tenant_id = ?` | `"tenant_id" collate "C" = cast($n as text)` |
| ID | `typeof`・NULの除外・長さ・`GLOB` | `octet_length(id) between 1 and 256 and id collate "C" ~ '^[!-~]+$'` |
| 属性の妥当性 | 行ごとの`typeof`（型の違う値、範囲外の整数、NUL、2,048 bytes超） | `bigint`の列の範囲、文字列の列の`octet_length <= 2048`だけ（列の型が値の型を決める。textはNULを持てない） |
| 比較 | `COLLATE BINARY`、整数・booleanはBigInt | `COLLATE "C"`、値は`cast($n as text\|bigint\|boolean)` |
| 並び・keyset | `ORDER BY id COLLATE BINARY`、`id > ?` | `ORDER BY "id" collate "C"`、`"id" collate "C" > cast($n as text)` |

- **調べて分かったこと:**
  - **非決定的なcollation:**
    - ICUの大文字小文字を区別しないcollation（`und-u-ks-level2`、`deterministic = false`）の列では、列のcollationの`=`が`'USER-A'`と`'user-a'`を等しいとする。`COLLATE "C"`を付けると、byteが一致する行だけになる（§4の試験）。
    - IDの列がICUのcollation（`und-x-icu`）だと、`ORDER BY id`の順はbyte順と違う（`T-1`が`a…`・`t-…`の後になる）。
  - **int4の列:** `integer`の列と、int4の範囲を超える値（`2 ** 40`、`2 ** 53 - 1`）を比べる場合、parameterの型を推論に任せると、parameterがint4になってqueryが失敗する。parameterを`bigint`に固定すると、「等しくない」になる。
  - **driverの値:** node-postgresは`bigint`（int8）を10進の文字列で返し、`integer`・`smallint`は数、`boolean`はboolean、`text`は文字列で返す。`attributesOf`は、整数の文字列・BigIntを安全な範囲で数にする。範囲外はBigIntのまま渡し、authorizeが拒否する（INVALID_INPUT）。条件も同じ行を除く。
  - **ホストの条件の括弧:**
    - 最初の実装は、ホストの条件を括弧なしでANDしていた。`a or b`を渡すと、周りの条件に結び付き、planの集合を広げうる。
    - DBなしの試験（文の形）で見つけ、括弧で包むように直した。
    - 実PostgreSQLでも、`id <> 't-1' or true`がほかのtenantの行を出さないことを確かめた（§4）。
- **前提（`checkMapping`）:**
  - サーバーのencodingがUTF8であること。SQL_ASCIIのDBでは`server_encoding`の問題として報告する（§4）。
  - mappingの各列が、宣言した型で存在すること（`information_schema.columns`の`data_type`）。
  - 起動時に1回呼び、問題があれば一覧のrouteを拒否する（ホストの責任）。

### 3.2 パッケージの形

- **Kyselyはpeer:**
  - ホストのKyselyのinstanceで文を作る。consumerでは、adapterから解決したKyselyとconsumerのKyselyが同じ実体だった（`app.mjs`）。
  - adapter自身がqueryを実行するのは`checkMapping`だけ。
- **lib dom:**
  - Kyselyの型定義（`dist/util/abort.d.ts`、`dist/dialect/pglite/pglite-dialect-config.d.ts`）は、`AbortSignal`・`Blob`・`File`を名指しする。`lib: ["es2023"]`・`types: []`では型の検査が通らない（`skipLibCheck: false`）。
  - このパッケージだけ`lib`に`dom`を加え、`check-boundaries`の`allowedLibs`で許した。
  - ソースのimportの制限（`@accesskit/core`・`kysely`だけ）、ambientの禁止、時計・乱数の禁止は、他のpure packageと同じ。
- **bundle（neutral）:** `@accesskit/plan-kysely`とKyselyの102個のmoduleで、45,778 bytes、gzip 11,605 bytes（budgetは置いていない）。Node組込みは要らない。

## 4. 試験

### 4.1 実PostgreSQL（`pnpm run test:postgres`、8件）

型の違う2つの表で、同じTicketの型を試す。

| 表 | 列 |
|---|---|
| `tickets` | text・boolean・bigint（DBのcollationはC.UTF-8） |
| `tickets_ci` | tenant・owner・statusは非決定的なICUのcollation（大文字小文字を区別しない）、IDはICUのroot collation、priorityは`integer`（int4） |

行は次の値を含む。NULL、2,048 bytes超の文字列（`x`の2,049個、`あ`の683個）、大文字小文字・空白・非ASCIIの違い、不正なID（空、空白、制御文字、非ASCII、全角、257文字、NULL）、ほかのtenant、安全な範囲を超える整数（`2 ** 60`、`±2 ** 53`）。

| 試験 | 結果（seed 20261203） |
|---|---|
| I02（`tickets`）: 条件が選ぶ行、COUNT、`ORDER BY id LIMIT k`の先頭が、`attributesOf`のsnapshotをauthorizeが許す行と一致。文にplanの値がない | 200回pass。ok 90、ok以外 110、許された行 108、拒否された行 302、行のあるplan 43 |
| I04（`tickets`）: statusのfilterつきのkeysetのページが、許された行のうちそのstatusの行と一致 | 200回pass。ページ送り 65（複数ページ 31）、開示されないfieldのfilterの拒否 25、ページ 357 |
| I02（`tickets_ci`） | 200回pass。ok 90、ok以外 110、許された行 123、拒否された行 287、行のあるplan 45 |
| I04（`tickets_ci`） | 200回pass。ページ送り 65（複数ページ 29）、拒否 25、ページ 353 |
| collation・int4 | 列のcollationでは`'user-a'`が3行に一致し、planの条件では1行。int4を超える値とは等しくない。filterもbyteで比べる |
| parameter・ホストの条件 | SQLに見える値はparameterのまま。ホストの条件はLIMITの前にANDされ、`or true`を含んでもplanの集合を広げない |
| 送れない文字列・catalogにない属性（PR #37のレビュー） | 孤立したsurrogate（`'\ud800'`）をparameterに送ると、node-postgresのUTF-8でU+FFFDになり、U+FFFDの行に一致する（authorizeの`===`では一致しない）。この欠陥を実DBで示したうえで、grant・deny・tenant・位置・filterの文字列の孤立surrogateは`unsupported`。NULを含むparameterはPostgreSQLがqueryごと拒否することを示し、NULも同じく`unsupported`。surrogateの対（`'\u{1F600}'`）は通る。catalogにない属性を含むmappingも`unsupported` |
| `checkMapping` | 正しいmappingはok。int4の列をbigintと宣言、`numeric`・`json`の列、存在しない表、表名の注入、SQL_ASCIIのDBを、それぞれ問題として報告 |

所要は約3.6秒（コンテナの起動を除く）。

### 4.2 DBなし（`pnpm test`、5件）

| 試験 | 内容 |
|---|---|
| parameterと識別子 | 値はすべて型つきのparameter。識別子はmappingから、引用符つき。空のgrantのgroupは`true`、mappingにない必須の属性は`false` |
| 未対応 | okでないplan、列名、型の違い（catalog・列の型）、`numeric`・`json`、空のgrant、未知の属性・演算子、空の`in`、安全な範囲外の整数、型の違う値、孤立したsurrogate・NULを含む文字列（grant・deny・tenant）、planのcatalogにないmappingの属性 → `unsupported`（広い条件にしない） |
| `pageOf` | keyset、開示されたfieldだけのfilter、limitの範囲（1〜101）、位置の型、位置・filterの値の孤立surrogate・NUL、ホストの条件（`or`を含んでも括弧で包む） |
| `attributesOf` | NULLは欠落、int8の文字列・BigIntは安全な範囲で数、範囲外はBigInt、整数でない文字列はそのまま |
| `checkMapping` | 不正なmapping・表名・schema名は、queryせずに拒否 |

## 5. 欠陥注入

`src/index.ts`に1つずつ注入し、DBなしの試験と実PostgreSQLの試験を走らせた。12件すべてを検出した（P10〜P12はPR #37のレビューの指摘への対応で加えた）。

| 注入 | 検出した試験 |
|---|---|
| P1 文字列の比較に`COLLATE "C"`を付けない | 実DB 3件（`tickets_ci`のI02・I04、collation）、DBなし 2件 |
| P2 `bigint`の範囲の妥当性を外す | 実DB 2件（`tickets`のI02・I04）、DBなし 1件 |
| P3 文字列の2,048 bytesの上限を外す | 実DB 4件 |
| P4 IDの形の検査を外す | 実DB 4件 |
| P5 必須の属性の`IS NOT NULL`を外す | 実DB 4件、DBなし 1件 |
| P6 ホストの条件を括弧で包まない | 実DB 1件、DBなし 1件 |
| P7 整数のparameterを`integer`にする | 実DB 5件、DBなし 1件 |
| P8 tenantを列のcollationで比べる | 実DB 3件、DBなし 1件 |
| P9 ORDER BY・keysetに`COLLATE "C"`を付けない | 実DB 1件（`tickets_ci`のI04）、DBなし 1件 |
| P10 planの値の孤立surrogateを拒否しない | 実DB 1件、DBなし 2件 |
| P11 catalogにないmappingの属性を拒否しない | 実DB 1件、DBなし 1件 |
| P12 planの値のNULを拒否しない | 実DB 1件、DBなし 2件 |

## 6. 検証

| コマンド | 結果 |
|---|---|
| `pnpm run test:postgres` | 8件中8件pass（I02・I04の数は§4.1と同じ） |
| `node --test packages/plan-kysely/test/plan-kysely.test.mjs` | 5件中5件pass |
| `node scripts/check-boundaries.mjs` | ok（plan-kyselyを含む9パッケージ） |
| `pnpm run package:check` | ok。plan-kyselyのtarballは4ファイル・6,048 bytes。consumerの型の検査（`app.ts`と`plan-kysely.ts`）ok |
| `pnpm test` | 498件中498件pass、fail 0（既存の493件は変えずにpass） |
| `pnpm audit` | 既知の脆弱性0件 |

## 7. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | 更新のTOCTOU・失効の有効時点（ADR-016の追加条件）を、PostgreSQLの行ロック（`SELECT … FOR UPDATE`）か認可の版のCASで確かめる | I3-01b |
| 2 | RLSの規則: 接続ロールがBYPASSRLSを持たない、所有者がRLSを回避しない（必要なら`FORCE ROW LEVEL SECURITY`）、認可のcontextをtransactionの中だけで設定し、接続の再利用で漏れない | I3-01b |
| 3 | receiptの一意性、有効化のCAS、outboxの取得とlease、cursorの共有store、一覧のN+1（I1-08e §8 #3） | I3-01c |
| 4 | `COLLATE "C"`の比較・並びに使えるindex（`(tenant_id collate "C", id collate "C")`など）と、10万行での一覧の計画・時間。列のcollationが違うと、既存のindexが使われない場合がある | I3-01c（N+1と一緒に） |
| 5 | ADR-037の採否（一覧の部分） | PO |
| 6 | reference hostのSQLiteのadapter（`examples/reference-host/src/plan-sql.mjs`）も、planの文字列の孤立surrogateを拒否していない。SQLiteのdriverもUTF-8で送るので、同じ食い違いがありうる（未確認）。また、macOSのCIで1回、reference hostの413の試験（1 MiBを超えるbody）が`fetch failed`（EPIPE）で失敗した。ホストは413を答えてbodyの残りを読まずに接続を閉じる設計なので、clientが書き終える前に閉じられると、応答を読む前に書き込みが失敗しうる（試験側の競合。この変更の範囲外）。I3-01aの範囲外 | 別Issue |

## 8. 安全上の残余リスク

- **`checkMapping`を呼ぶのはホスト:** 呼ばずに、列の型が宣言と違う（`numeric`の列を`bigint`と宣言するなど）と、条件と`attributesOf`が食い違いうる。SQLiteのadapterは行ごとに型を確かめたが、この版は列の型を前提にする。
- **encoding:** UTF8でないDBでは一致を保証しない。`checkMapping`が報告する。
- **ホストの条件はホストのコード:** 括弧で包むので、ANDの外へは広がらない。ただし、条件の中身（副作用のある関数、遅いsubquery）はホストの責任である。
- **型の検査のlib dom:** パッケージのソースは、DOMの名前（`fetch`など）をコンパイラでは拒否されない。importの制限と、時計・乱数の禁止は`check-boundaries`が確かめる。
- **単一の実行環境:**
  - PostgreSQL 17.12の1台、DBのcollationはC.UTF-8。
  - 他の版（14〜16、18）、libcのlocale（`en_US.UTF-8`など）のDB、大きな表での性能は確かめていない。
- **イメージ:** 脆弱性のscanは未実施。試験は、loopbackのport、tmpfs、実行ごとのpasswordで隔離した。コンテナは外へ出られる。
- **ADR-037はproposed（一覧の部分）:** TOCTOU・RLSの受入（I3-01b）は未実施。採否はPOが決める。
