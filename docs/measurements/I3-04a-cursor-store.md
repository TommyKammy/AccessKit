# I3-04a | cursorの共有storeを製品APIに上げる（`@accesskit/plan-kysely/cursor`）

- 実施日: 2026-12-16 JST
- ブランチ: `i3/04a-cursor-store`（main `20f4765`の上）
- 位置付け: 改善計画 段階3。ADR-055（accepted、2026-12-16）のP1
- 受入（ADR-055 §1・§3・§5）:
  - 試験側の参照実装`pg-cursor.mjs`（I3-01d）を、意味を変えずに製品APIへ上げる。
  - ホストへの依存（表の名前、tenantのsetting、tenantsの表）は、検査できる名前で受け取る。
  - 前提（表の列と型、RLS）を、起動時の検査関数で確かめられる。
  - 実PostgreSQLの試験が、製品APIの上で同じに通る。
  - neutral platformで束ねられる（Node組込みなし）。
- 関係: ADR-055、ADR-037、ADR-039、INV-11、INV-12、INV-14
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Kysely 0.29.9、pg 8.23.1（試験だけ）、PostgreSQL 17.12（使い捨てのdocker container、digest固定）

## 1. 変更範囲

| ファイル | 内容 |
|---|---|
| `packages/plan-kysely/src/cursor.ts`（新規） | cursorの共有store（§2）。subpath `./cursor` |
| `packages/plan-kysely/src/names.ts`（新規、非公開） | 名前の検査（`COLUMN`・`SETTING`）と`roundTrips`。rootと`./cursor`で共有する |
| `packages/plan-kysely/src/index.ts` | 上の3つを`names.ts`から読む（公開APIは変えない） |
| `packages/plan-kysely/package.json` | `exports`に`./cursor`、説明 |
| `packages/plan-kysely/test/pg-cursor.mjs` | 削除（製品へ移した） |
| `packages/plan-kysely/test/pg-host.mjs` | 参照のschemaとしての`CURSOR_SCHEMA`（`cursorTableStatements({ tenantsTable: 'tenants' })`）と`cursorGrantsTo` |
| `packages/plan-kysely/test/pg-list.mjs`、`list.pg.mjs`、`interleave.pg.mjs`、`shadow.pg.mjs`、`bench/list.mjs`、`bench/shadow.mjs` | importを製品APIと`pg-host.mjs`に替えた |
| `packages/plan-kysely/test/cursor.test.mjs`（新規、6件） | DBなしの試験（§3） |
| `packages/plan-kysely/test/list.pg.mjs` | 実PostgreSQLの試験を2件足した（§3） |
| `scripts/faults/I3-04a.mjs`（新規） | 欠陥注入の一覧（§4） |
| `scripts/fault-injection.mjs`、`test/scripts/fault-injection.test.mjs` | 一覧の任意の`after`（§4） |
| `scripts/check-boundaries.mjs`、`test/scripts/check-boundaries.test.mjs` | pure packageの乱数の例外を、`src/cursor.ts`の`crypto.getRandomValues`だけに認める（§2） |
| `scripts/package-check.mjs`、`test/consumer/app.mjs`、`test/consumer/plan-kysely.ts` | `./cursor`のentry、束、公開APIと型の確認 |
| `docs/adr/ADR-055-…`、`docs/adr/README.md`、`docs/measurements/I3-01d-…` | 証拠の追記 |

## 2. 製品API（`@accesskit/plan-kysely/cursor`）

| 関数 | 意味 |
|---|---|
| `cursorTableStatements({ table, tenantSetting, tenantsTable })` | 表・index 2つ・RLS（enableとforce）・tenant policyを作る文（6つ）を返す。実行するのは表の所有者（ホストのmigration）。`tenantsTable`を渡したときだけ外部キーを付ける |
| `checkCursorTable(db, { table, schema })` | 起動時の検査。列（13）とその型、RLS（`checkRls`）。問題を列挙する |
| `issueCursor(db, record, { table, ttlMs, maxPerPrincipal, sweepBatch })` | 期限切れの削除（tenantの中、上限つき）、主体ごとの上限を超えた古い記録の削除、挿入の3文。handleを返す |
| `findCursor`、`forgetCursor` | handleのdigestで1文。handleの形でない文字列は、問い合わせずに`undefined`・`false` |
| `sweepExpired(db, { table, limit })` | 全tenantの期限切れを消す（保守のrole） |
| `refusalBeforePlan`、`refusalAfterPlan` | 拒否の判定（コードだけ）。`unknown`・`expired`・`actor`・`filter`、`plan`・`stale` |

意味は`pg-cursor.mjs`と同じにした。次の点も変えていない。
- handleは32 byteの乱数をbase64urlにした43文字。表にはSHA-256だけを置く。
- 期限はDBの時計（`clock_timestamp()`）で決める。
- 既定値は、期限5分、主体ごとに100件、1回の削除で100件。
- 拒否の種類と、記録を消すかどうか。

変えたのは次の点である。
- **乱数とdigest:** `node:crypto`をWeb Crypto（`crypto.getRandomValues`、`crypto.subtle.digest`）に替えた。製品パッケージは、neutral platform（Node組込みなし）で束ねて検査するためである。digestは`Uint8Array`でparameterにする（node-postgresはbyteaとして送る）。
- **名前:** 表の名前は引数で受け取り、検査して引用する。index名とpolicy名に接尾辞を付けても、PostgreSQLの63 byteに収まるよう、53文字までにした。
- **記録の検査:** 不正な記録は、問い合わせる前に`TypeError`にする。対象は、空の文字列、well-formedでない文字列、NULを含む文字列、負の`policyRevision`である。
- **起動時の検査:** `checkCursorTable`を足した。

**pure packageの規則との関係（レビューで見てほしい点）。**
- `check:boundaries`は、`@accesskit/plan-kysely`をpure packageとして扱い、時刻と乱数を禁じている。この規則はpure core（contracts/11 §1、ADR-002）から来ている。
- handleの乱数は、ADR-055（accepted）が「Web Cryptoで作る」と決めた。乱数の源をホストから受け取る形にしなかったのは、次の理由からである。
  - ホストが弱い源（`Math.random`など）を渡せてしまう。
  - 発行の安全性が、ホストの実装に依存する。
- そこで、規則に`secureRandomIn`を足し、例外を次に限った。
  - 対象は`src/cursor.ts`だけ。
  - 使えるのは`crypto.getRandomValues`だけ。`Math.random`・`randomUUID`・時刻は、そのファイルでも禁止のまま。
- coreと他のパッケージの規則は変わらない。

権限（文書に書いた）:
- 返答に使うroleは、表にSELECT・INSERT・DELETEが要る（記録は変えない）。
- sweepのroleは、tenant policyに制限されないSELECT・DELETEが要る。

## 3. 試験

**DBなし（`cursor.test.mjs`、6件、`pnpm test`の一部）。** Kyselyのlogで、送られる文と引数を取って確かめる（接続しないdriver）。
- **作る文:** 6文の中身、名前の引用、53文字の境界、不正な名前・settingの拒否。
- **`issueCursor`:**
  - 3文の形と引数。
  - handleの形（43文字、32 byte、20回とも違う）。
  - digestが`node:crypto`のSHA-256と一致し、handleそのものは引数にないこと。
  - 表の名前と選択肢が文に反映されること。
- **不正な記録・選択肢:** 問い合わせずに`TypeError`になる。
- **`findCursor`・`forgetCursor`・`sweepExpired`:** 文の形。handleの形でない文字列（42・44文字、`=`・`+`）は問い合わせない。
- **拒否の判定:** すべての場合。

**実PostgreSQL（`list.pg.mjs`、2件を追加）。**
- **`checkCursorTable`:**
  - 返答に使うroleで、生成した表が`ok`になる。
  - 所有者（superuser）で問題が出る。
  - 列の型が違う・列が足りない・RLSのない表で、その問題が列挙される。
  - ない表で、13列の欠落と`table_missing`が出る。
- **ホストが選んだ名前の表（`page_cursors`）:**
  - 既定の表に入らない。
  - 別のtenantから見えず、消せない。
  - 別のtenantの記録の挿入は、tenant policyに拒否される。

既存の試験は、cursorの関数を製品APIに替えただけで、件数・答え・文の数を変えずに通った。対象は、共有store、拒否、大きさ、1ページの文の数、割込み、shadowである。

## 4. 欠陥注入（`pnpm run faults -- I3-04a`）

一覧は`src/cursor.ts`（TypeScript）を書き換えるので、最初のstageで束ね直す（`tsc -b packages/plan-kysely`）。そのため、runnerに任意の`after`を足した。`after`は、実行の最後にファイルを戻した後で1回走るstageで、この一覧では戻したsourceから束ね直す。これで、`dist`に最後の欠陥が残らない。割込みのときは`after`を走らせないので、もう一度`pnpm exec tsc -b`を実行する（runnerの冒頭の注記）。

stage: build → `cursor.test.mjs` → `list.pg.mjs`（実PostgreSQL）。

| 欠陥 | 検出したstage |
|---|---|
| 表に別の値のdigestを入れる | cursor.test |
| handleの乱数を16 byteにする | cursor.test |
| handleの形を確かめない | cursor.test |
| 期限切れの記録をexpiredにしない | list.pg |
| 期限の単位を秒にする | list.pg（2件） |
| 主体ごとの上限を1つ多くする | cursor.test |
| sweepで期限を見ない | cursor.test |
| 記録の文字列の検査を弱める | cursor.test |
| 期限切れを拒否しない | cursor.test |
| 別のtenantをactorにしない | cursor.test |
| 別のfilterを拒否しない | cursor.test |
| actionの違いをplanにしない | cursor.test |
| epochの違いをstaleにしない | cursor.test |
| policyのrevisionの違いをstaleにしない | cursor.test |
| force row level securityを作らない | cursor.test |
| tenant policyのwith checkを外す | cursor.test |
| 表の列の型を確かめない | list.pg |
| 列が合えば表のRLSを確かめない | list.pg |

**18件中18件を検出した**（同値は0件）。runnerは最初に失敗したstageで止まるので、表は最初に検出したstageを示す。

他の一覧（I3-02a〜I3-03c）は、`pg-cursor.mjs`を書き換える欠陥を持っていなかった。そのため、書き直しは要らない。

## 5. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、`check:generated`、`check:boundaries`、DBなしの全試験） | 522件中522件pass（515件に、`cursor.test.mjs` 6件と`check-boundaries`の1件を足した） |
| `pnpm run test:postgres`（実PostgreSQL 17.12） | 82件中82件pass（80件に、`list.pg.mjs`の2件を足した） |
| `pnpm run faults -- I3-04a`（`--allow-dirty`、commit前の作業ツリーで実行） | baselineがpassし、18件中18件を検出した。終了後に`after`で束ね直した |
| `pnpm run package:check` | exit 0。tarballのentryは`index`と`cursor`。束: rootだけは`index.js`・`names.js`・Kyselyだけ（gzip 11,606 B）、`./cursor`はneutral platformで束ねられる（gzip 12,421 B）。consumerで公開APIと型を確認 |
| `pnpm audit` | 既知の脆弱性なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1/`） | 29件中29件OK |
| `pnpm-lock.yaml` | 変更なし |
| 試験の後のcontainer（`org.accesskit.owner`のlabel） | 0件 |

- **benchは実行していない:** `bench/list.mjs`と`bench/shadow.mjs`は、importを替えただけで、10万行のbenchは実行していない（`node --check`で構文だけ確かめた）。
- **他の一覧も影響しない:** 他の欠陥注入の一覧は、`fault-injection.test.mjs`で、今のコードに当たることを確かめた（すべてのfindが1回だけ現れる）。

## 6. 引継ぎ

- **I3-04b（ADR-055 P2）:** 判定の後の確認（`pg-recheck.mjs`）と一覧の1ページ（`pg-list.mjs`の`batched`）を`./list`に上げる。`per_row`は試験側に残す。
- **P3の候補:** receiptとoutbox、観測の集計。P1・P2の後に決める。

## 7. 安全上の残余リスク

- **表の作成と権限はホストのもの:**
  - `cursorTableStatements`は文を返すだけで、実行・migration・権限の付与はホストが行う。
  - `checkCursorTable`は列・型・RLSを確かめるが、権限の過不足は確かめない。例えば、返答に使うroleにUPDATEがあっても、問題として出ない。
- **同時の発行:** 主体ごとの上限は、同時に発行すると、その数だけ超えうる。次の発行で戻る（I3-01dと同じ）。
- **digestとhandleのエントロピー:** 32 byteの乱数は総当たりで見つからない前提で、digestにsaltは付けない（I3-01dと同じ）。
