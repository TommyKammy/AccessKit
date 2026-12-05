# I1-02 | 限定query plan（parameter bind、単体認可との一致、LIMIT前の認可）

- 実施日: 2026-12-05 JST
- ブランチ: `i1/02-restricted-query-plan`（main `4fd3688`の上）
- 受入: I02（一覧で、認可をLIMITより前に適用する。未許可の行が、件数・順序・ページの位置に影響しない）
- 追加の受入条件: ADR-007（DOC-01、2026-12-05 PO決定）。単体認可と一覧の意味論の一致を、実DBの取得結果まで含めて確かめる（NULL、属性欠落、mandatory deny、COUNT、ページング、未対応条件。cursorはI1-03）
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite）、pnpm 12.23.0、TypeScript 6.0.3、fast-check 4.10.3

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/core/src/plan.ts`（新規） | `planAccess(compiled, principal, subjectType, action, expectedAccessEpoch)`。行に依存しない検査を`authorize`と同じ順で行い、候補の規則からplanを作る。providerは呼ばない。純粋、例外を投げない、結果は深くfreezeする |
| `packages/core/src/contract.ts`・`index.ts` | `PlanCondition`・`QueryPlan`の型と`planAccess`を公開APIに加えた（追加だけ） |
| `packages/core/test/plan.test.mjs`（新規、6件） | 例のpolicyでのplan、候補の抽出、rankの順、条件のない候補deny、providerのversion、providerを呼ばないこと、例の行の全組合せで`authorize`と一致すること |
| `test/property/plan.property.test.mjs`（新規、1件） | ランダムなpolicy・要求で、planの集合と`authorize`のallowが一致する（CASLと参照provider） |
| `test/support/plan-evaluator.mjs`（新規） | ADR-038 §3の定義から書いた、試験用のplanの評価器（coreとコードを共有しない） |
| `packages/core/test/contract.typetest.ts`・`exports.test.mjs`、`test/consumer/app.mjs`・`app.ts`、`scripts/package-check.mjs` | 公開APIの追加に合わせた。実tarballのconsumerで`planAccess`を呼ぶ。core-authzのbundleに`planAccess`を含める |
| `examples/reference-host/src/plan-sql.mjs`（新規） | planをSQLiteのWHERE句にするadapter（`whereOf(plan, mapping)`）。値はすべてparameter bind、列名は固定のmappingだけ |
| `src/snapshot.mjs` | 属性のmappingにcatalogの型を加えた。`TICKET_PLAN_MAPPING` |
| `src/db.mjs` | `listIds(plan, limit)`: WHERE句をORDER BY id・LIMITの前に置く1つの文 |
| `src/host.mjs` | `GET /v1/tickets?limit=N`（一覧）。単体の読取りを`readTicket`にまとめ、単体GETと一覧の各行で同じものを使う |
| `test/list.test.mjs`（新規、10件） | 一覧の経路（§3） |
| `test/plan-sql.property.test.mjs`（新規、2件） | 型の緩いSQLiteの表での性質試験と、bind・collation・unsupportedの試験 |
| `test/host.test.mjs` | `/v1/tickets`が404であることの検査を外した（一覧のrouteになったため） |
| ADR | ADR-038（proposed）を追加。ADR-007の証跡とREADMEを更新した |

新しい依存はない。

## 2. 仕様（ADR-038）

**planの型（contracts/11 §2の差分）:**

- `eqPrincipalId`は、coreが`eq`（主体のID）へ束縛する。planの条件は`eq`・`in`だけである。
- `attributes`（catalogの属性名と型）と`requiredAttributes`（候補の規則が参照する属性）を加えた。行の型違い（rank 1・3）と属性の欠落（rank 7）はerrorなので、adapterがその行を除けるようにする。
- 拒否は`status: 'deny' | 'error'`と`reasonCode`（固定の集合）。`unsupported`はadapterの答えにした。

**planの集合と`authorize`は同値:** 行がplanの集合に入るのは、tenant・typeが一致し、属性がすべてcatalogの型で、必須属性がすべてあり、grantのAND群のどれかが一致し、denyのAND群のどれも一致しないときだけである。

**SQLiteのadapter:** 次のANDである。

| 部分 | SQL | 単体の経路の対応 |
|---|---|---|
| tenant | `tenant_id = ?` | rank 5（行） |
| ID | `typeof(id) = 'text'`、NUL byteを含まない、長さ1〜256、可視ASCIIだけ（GLOB） | rank 1（resourceのID） |
| 保存値の妥当性 | 属性の列ごとに、NULLか、変換後にcatalogの型になる値だけ（整数は安全な範囲。整数値のREALを含む。文字列は2,048 UTF-8 bytes以下。booleanは整数の0・1） | rank 1・3（ADR-032の変換規則） |
| 必須属性 | `IS NOT NULL` | rank 7 |
| grant | AND群のOR（空のAND群は`1`） | rank 9 |
| deny | `NOT (AND群のOR)`。必須属性の後なので、NULLに出会わない | rank 8 |

文字列は`COLLATE BINARY`で比べる。値（tenant、条件の値、範囲の上下限、LIMIT）はすべて束縛変数で、整数とbooleanはBigIntで渡す。

**一覧の経路（`GET /v1/tickets?limit=N`）:**

1. `limit`は1〜100（既定20）。ほかのquery（cursor・offset・fieldsを含む）は400。
2. sessionの主体のplanを作る。`STALE_CONTEXT`ならsnapshotを1回取り直して作り直す。planが`ok`でなければ空のページ（`{"items":[]}`）。理由はログだけに書く。
3. adapterがplanを適用できなければ404（ほかの拒否と同じ）。
4. 選んだIDを1件ずつ、単体GETと同じ`enforceRead`で読む。1件でも届けられなければ、ページ全体を503で拒否する（部分的なページは返さない）。ログには行の位置だけを書き、IDは書かない。
5. 応答の直前に、ページの各行を読み直して、認可したときのversionのままであることを確かめる。そのあと、session・policy・epochがplanと同じことを確かめる。違えばplanから1回だけ作り直し、それでも違えば503（PR #20のレビュー）。
6. 本文は`{"items":[` + 各行の封印済みbytes（`,`区切り）+ `]}`。1 MiB（04 §5）を超えれば503。総件数は返さない。

## 3. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、check:generated、check:boundariesを含む） | 272 tests / pass 272 / fail 0（I1-01の253件に19件を加えた） |
| `node --test examples/reference-host/test/`（3回続けて） | 3回とも37件pass |
| 性質試験（`AK_RUNS=8000`。SQLの試験は1/4の2,000 run） | pass。plan:decisionの組合せは`ok:allow` 2,856件、`ok:NO_GRANT` 2,474件、`ok:INVALID_INPUT` 1,406件ほか。SQLの試験はWHERE句の通る2,000中872 run、許可行635・拒否行3,453 |
| 性質試験（`AK_SEED`=1・42・777、`AK_RUNS=4000`） | 3つのseedすべてでpass |
| `pnpm run package:check` | ok。`@accesskit/core`のtarballは24 files・31,162 bytes（E1-04は22 files・29,389 bytes）。core-authzのgzipは10,584 bytes（E1-04は10,004、予算20 KiB） |

`pnpm run bench`は実行していない。`authorize`・`enforceRead`のコードは変えておらず、一覧の経路は参照ホストだけにあるため。

| 試験 | 内容 |
|---|---|
| coreのplan（`plan.test.mjs`） | employeeのread planは、`ownerId eq user-a`（束縛済み）のgrant、`restricted eq true`のdeny、必須属性`ownerId`・`restricted`。<br>・候補の抽出: 未登録のroleを除く。serviceはhumanのgrantを得ない。`roles: []`はdenyだけ。<br>・rankの順: 形→policy→type・action→epoch→tenant→inactive。<br>・条件のない候補denyは`MANDATORY_DENY`（`NO_GRANT`より前）。providerのversionが変われば`INVALID_POLICY`。<br>・providerを呼ばない。呼出し側の配列を後で変えてもplanは変わらない。<br>・例の行（ownerId・restricted・status・priorityの欠落と範囲外を含む144行＋別tenant・型違い・未登録属性）×主体14×action 2で、planの集合と`authorize`が一致 |
| coreの性質試験 | ランダムなpolicy（0〜2 deny、1〜8 grant）と要求（未登録role、別tenant、inactive、stale、属性の欠落、別tenantの行、型違いの属性）で、planの集合と`authorize`のallowが一致する。行に依存しない拒否は、正しい行に対する`authorize`の理由と同じ |
| SQLの性質試験（`plan-sql.property.test.mjs`） | 型を宣言しない表（BLOB affinityで値はそのまま保存される）に、ランダムな行を最大40件入れる。<br>・値: NULL、型違い（整数の文字列、BLOB）、整数値・小数のREAL、安全な範囲外の整数（±2^53、2^60）、2,048・2,049 bytesの文字列（ASCIIと3 byteの文字）、大小文字・空白の違い、不正なID（空、空白、非ASCII、257文字、整数、NUL byteを含むもの）、NUL byteを含む文字列、別tenant。<br>・ランダムなpolicyと主体で、WHERE句が選ぶ行の集合、`COUNT(*)`、`ORDER BY id LIMIT k`（k=1・2・3・全件・全件+1）が、単体の経路（保存値→`resourceOf`→`authorize`）のallowと一致する。<br>・SQLの文字列にplanの値が入らない |
| bind・collation・unsupported | SQLに見える値（`' OR 1=1 --`、`DROP TABLE`）は束縛変数にだけ入る。<br>・列名がidentifierでなければunsupported。mappingの型がcatalogと違えばunsupported。<br>・mappingにない必須属性は、空の集合（`0`）。<br>・未知の演算子、型の合わない値、空のgrant集合はunsupported。<br>・`COLLATE NOCASE`の列でも、大小文字を同一視しない |
| 一覧と単体GETの一致（`list.test.mjs`） | org-aの全session（9）×limit（1・2・3・5・20・100・既定）で、ページの本文は、単体GETで200になるticketの本文を、ID順に並べた先頭limit件とbyte単位で同じ |
| LIMIT前の認可 | agentのlimit=3は`t-01, t-02, t-04`（restrictedの`t-03`と範囲外の`t-05`は位置を取らない）。<br>・別tenantの、先に並ぶID（`t-00`）は出ない。<br>・fieldは行ごと（employeeに`internalNote`はない）。<br>・policyのないtenantは404（単体GETと同じ） |
| 空のページ | membershipが無効な主体、未登録roleだけの主体は`{"items":[]}`。ログに理由（`NO_GRANT`等）があり、IDはない |
| query・認証・method | `limit`の0・101・01・-1・1.5・空・文字、重複、cursor・offset・fieldsは400。sessionがなければ401。GET以外は405 |
| staleと作り直し | roleの変わったsessionは、取り直したroleのページになる（agentのページと同じ）。<br>・行の読取り中にepochが1回変わる: 作り直して200。<br>・lookupのたびに変わる: 503。<br>・最後の行の後・応答の前に失効する: 作り直して空のページ。<br>・毎回変わる: 1回作り直した後に503 |
| ページ全体の拒否 | 一覧の後に行が消える: 503。ログは`row: 2, rows: 5`と`NOT_FOUND`で、IDはない。<br>・adapterが`authorize`の拒否する行を返す（壊れたadapter）: 503（`MANDATORY_DENY`）。<br>・adapterがunsupported: 404 |
| ページの大きさ | 上限ちょうどは200、1 byte小さい上限では503（切り詰めない） |
| 期限 | 行の読取り中に期限が過ぎる: 503。遅れたlookupは、応答にもログにも出ない |

## 4. 試験が欠陥を検出すること

**参照ホスト（adapterと一覧の経路）:** 20通りの欠陥を1つずつ入れた。**結果: 20通りすべてで試験が失敗した。** レビューの修正の後に、1通り（§6）を加えた。

| 区分 | 欠陥 |
|---|---|
| 3値論理 | 必須属性の`IS NOT NULL`を外す。必須属性を1つも扱わない（denyの否定がNULLに出会う） |
| 保存値の妥当性 | 整数の範囲を外す。整数値のREALを通さない。小数のREALを通す。文字列の保存の型を確かめない。文字列の上限を1 byte緩める。booleanの保存の型を確かめない |
| IDとtenant | IDの形を確かめない。IDの保存の型を確かめない。tenantで絞らない |
| deny・比較 | denyの否定を外す。`COLLATE BINARY`を外す |
| 一覧の経路 | planをLIMITの前に適用しない（tenantだけで絞る）。届けられない行を飛ばして部分的なページを返す。応答前の確認を外す。作り直さずにすぐ拒否する。staleのsnapshotを取り直さない。ページの大きさを確かめない。`limit=0`を受ける |

`COLLATE BINARY`を外す欠陥は、型を宣言しない表とSTRICTのTEXT列（どちらも既定の照合はBINARY）の試験だけでは検出できない（照合の既定から判断した。この状態での欠陥注入は実行していない）。そのため`COLLATE NOCASE`の列での試験を加え、その試験が欠陥を検出することを確かめた。

**core（`planAccess`）:** 11通りの欠陥を入れた。**結果: 9通りで試験が失敗した。**

失敗した9通り: `eqPrincipalId`を束縛しない、kindを無視する、actionを無視する、必須属性をgrantだけから取る、条件のない候補denyを`MANDATORY_DENY`にしない、epochを確かめない、inactiveを確かめない、tenantを確かめない、providerのversionを確かめない。

**残った2通り（等価な変更）:**

- **`roles: []`をgrantにも当てる:** policyのschemaが、grantの空の`roles`を拒否する（compileの前に失敗する）。
- **未登録のroleを候補の抽出に使う:** `compilePolicy`が、未登録のroleを参照する規則を拒否する（`INVALID_POLICY`）。そのため、未登録のroleに一致する規則はない。

どちらも`authorize`と同じ形で書いてあり、変えていない。

## 5. 後続Issueへの引継ぎ

| # | 事項 | 反映先 |
|---|---|---|
| 1 | cursor（キーセット、server-side handle、tenant・主体・action・policy ref・epoch・filter/sort・位置・期限への束縛）。この一覧はlimitだけで、2ページ目以降を取れない | I1-03 |
| 2 | 更新・削除と一覧の競合（固定snapshotを保証しない。一覧の後に消えた行は、ページ全体の503になる）。失効の有効時点とTOCTOU（ADR-016の追加条件） | I1-04 |
| 3 | PostgreSQL・Kyselyのadapter（ADR-037）。SQLiteの`typeof`に当たる保存値の妥当性は、PostgreSQLでは列の型とCHECKで決まる部分が多い。同じ性質試験を実PostgreSQLで行う | I3-01 |
| 4 | 一覧のN+1（行ごとに`enforceRead`で2回、ページの確認で1回の主キー検索）。limit=100で最大300回。性能はI1のGateで測る | I1-08（Gate）までに |
| 5 | 一覧の`no_policy`・`unsupported`・`page_refused`（planとauthorizeの不一致）を運用指標に出す（I1-01の引継ぎ #4と同じ） | I1-08（Gate）までに |
| 6 | NOT NULLでない列への適用: 2026-12-05 PO決定で03 §5に従う（ADR-007の追加条件を読み替え。ADR-038 §PO決定）。I3-01のPostgreSQL adapterも、欠落の意味論を明示するか、できなければunsupportedにする | I3-01 |

GitHubのIssueは作成していない（外部サービスへの書込みは、POの指示があるときだけ行う）。

## 6. PR #20のレビューの修正

### 1回目のレビュー（`e19d008`）

**指摘（Codex、P2）:** 保存したticketのIDにNUL byteがある（例: `t-00\0bad`）と、SQLiteの`length()`と`GLOB`はTEXTのNULの手前までしか見ない。そのため、IDの条件がその行を通す。行は先頭に並び、LIMITの位置を取る。行ごとの`authorize`はIDを拒否する（可視ASCIIでない）ので、ページ全体が503になる。漏えいはないが、正しいページを返せない。

**再現:** `node:sqlite`で、`length(id)`は4、`length(CAST(id AS BLOB))`は8、GLOBは真だった。この環境のNodeは、NULを含む文字列をそのまま返した（指摘の環境では切り詰められた）。どちらの場合も、`authorize`か単体のlookupで拒否され、503になる。

**修正:** IDの条件の先頭に`instr(CAST(id AS BLOB), x'00') = 0`を置いた。属性の文字列は、byte長（`CAST AS BLOB`）と`COLLATE BINARY`の比較なので、NULの後ろも比べる。そのため変えていない（性質試験で一致を確認した）。

**試験:**

- 性質試験: IDにNULを含む値を4つ、文字列にNULを含む値を4つ加えた（2,048 bytesの境界のものを含む）。
- 一覧の試験: 先頭に並ぶNUL入りのIDの行を加えた。agentの`limit=1`は`t-01`である。
- 欠陥注入: 修正を外すと、一覧の試験7件と性質試験が失敗した。
- `pnpm test`: 272 tests、pass 272。性質試験は`AK_SEED`=1・42、`AK_RUNS=4000`でもpass。

### 2回目のレビュー（`4b08598`）

**指摘1（P1）: ページに入れた行を、応答の前に確かめ直していない。** 後の行を読む間に、前の行がrestrictedになる・所有者が変わると、古い判定で封印したbytesがそのまま返る。ページの確認はpolicyと主体のepochだけで、resourceの更新はepochを進めない（03 §4の応答時のresource version確認、INV-11）。

- **修正:** 届けた各行のversion（判定のevidenceの`resourceVersion`）を残す。応答の直前に、ページのすべての行を読み直し、versionが同じことを確かめる。行を先に読み、session・policy・epochはその後に、awaitを挟まずに確かめる。違えば1回作り直し、それでも違えば503。
- **試験:** 2行目を読む間に1行目をrestricted（version 2）にする: 作り直して`t-02, t-04`。毎回versionが変わる: 作り直した後に503。

**指摘2（P2）: 文字列の属性のNUL byte。** Node 24の読込みは`'user-a\0x'`を`'user-a'`で返し、SQLは全bytesで比べる。そのため、単体で読める行が一覧から消える（denyの条件では、選んだ行がページ全体を503にする）。この環境（Node 26）の読込みは全体を返すので一致していたが、読込みの実装に依存していた。

- **修正:** 文字列の属性にNUL byteを含む値は、両方の経路で不正にそろえた。
  - ticketのlookup（`TICKET_SELECT`）が、文字列の属性ごとに、保存のbytesにNULがあるかをSQLiteに問い、結果に付ける。`resourceOf`は、その値をBigIntとして渡す（`authorize`は`INVALID_INPUT`）。フラグのない行は、ホストの誤りとして例外にする。
  - 一覧のSQLは、文字列の妥当性の条件に`instr(CAST(c AS BLOB), x'00') = 0`を加えた。
  - ADR-032の変換規則に1行を加えた。
- **試験:** 一覧の試験に、所有者にNULを含む行（`t-12`）を加えた。単体GETはどの主体にも404、一覧には出ない。NULで切った値を渡しても無効のまま。性質試験では、NULで切る読込みを模した照合でも、許可の集合が同じことを確かめる。

**欠陥注入（5通り、すべて検出）:** ページの確認でversionを比べない。行を読み直さない。snapshotがNULのフラグを無視する。SQLの文字列のNUL条件を外す。SQLのIDのNUL条件を外す。

**結果:** `pnpm test`は274 tests、pass 274。参照ホストの試験は2回続けて39件pass。性質試験は`AK_SEED=42`、`AK_RUNS=4000`でもpass。

## 7. 依存差分

外部依存の追加はなく、lockfileの差分もない。

## 8. 安全上の残余リスク・未検証

- **不正なUTF-8のTEXT:** SQLiteのTEXT列には、不正なUTF-8を保存できる。読み出したJavaScriptの文字列は置換文字を含み、SQLのbyte比較と`===`の比較が食い違い得る。誤って一覧に出る方向は、行ごとの`authorize`がページ全体の503にする。一覧から漏れる方向（見えるはずの行が出ない）は残る。性質試験では不正なUTF-8を生成していない。
- **一覧のbodyの形は参照ホストのもの:** 各行は`enforceRead`の封印済みbytesのままで、ページの枠（`{"items":[…]}`）は参照ホストが付ける。ページ全体の封印・出力schemaは定めていない（D1の`protectRead`は1件ずつ）。
- **総件数は返さない:** 03 §5の初期の方針どおり。件数が必要になったら、同じWHERE句の`COUNT(*)`（性質試験で一致を確認済み）を使う。
- **時間による手掛かり:** 一覧の応答時間は、planの集合の大きさと、行ごとの読取りの回数に依存する。未許可の行の数は、SQLの実行時間に影響し得る（索引の範囲による）。測っていない。
- **adapterは参照ホストのSQLiteだけ:** 型を宣言しない表とSTRICTの表で確かめた。別のDB、別のmappingは、それぞれの性質試験が要る。
- **ADR-038はproposed:** 採否はPOが決める。NOT NULLでない列への適用は、2026-12-05のPO決定で03 §5に従うことが決まった。
