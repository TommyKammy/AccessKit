# I3-03a | 文の区切りごとの割込み試験

- 実施日: 2026-12-15 JST
- ブランチ: `i3/03a-interleaving`（main `dcb1a0c`の上）
- 位置付け: 改善計画 段階2の4（開発プロセスの改善）。PR #42と#43のレビューの指摘の多くは、同じ種類だった。判定の後、確認の前に別のtransactionが変更をcommitし、経路が古い判定で答える（またはcommitする）穴である。これまでの試験は、割り込ませる場所を試験ごとに手で選んでいた
- 受入: 経路の各文の後に変更を1つずつcommitし、INV-11（epoch・versionの変更の後に古い判定で返却・commitしない）を網羅的に確かめること。確認やロックを外す欠陥を検出すること
- 置き場所: 試験側（`packages/plan-kysely/test/`）。製品パッケージ、契約、fixtureは変えない
- 関係: INV-11、03 §4、ADR-016、ADR-054
- 追記（I3-04b、2026-12-16）: 一覧のbatchedと、per_rowと共通だった確認（epoch、policy）は、製品の`@accesskit/plan-kysely/list`（`src/list.ts`）に移した（ADR-055 P2、[I3-04bの記録](I3-04b-list.md)）。§3の欠陥のうち一覧の4件（書換え5か所）は、`src/list.ts`を対象に書き直し、最初に束ね直す（`scripts/faults/I3-03a.mjs`）。per_rowの2件は試験側の`pg-list.mjs`のままである。以下は2026-12-15の時点の記録である
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Kysely 0.29.9、pg 8.23.1（試験だけ）、PostgreSQL 17.12（公式イメージ、I3-01aと同じdigest）

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/plan-kysely/test/pg-interleave.mjs`（新規） | 割込みの道具`explore`、文の読み方`readsRow`・`readsTable`、集計`tally`（§2） |
| `packages/plan-kysely/test/interleave.pg.mjs`（新規、6件、`pnpm run test:postgres`） | 7つの経路 × 4つの変更（§3） |
| `packages/plan-kysely/test/interleave.test.mjs`（新規、2件、`pnpm test`） | `readsRow`・`readsTable`のDBなしの試験 |
| `packages/plan-kysely/test/pg-support.mjs` | `connect`に`trace`（各文の後に待つ関数。文、値、返した列の名前を受ける）を追加 |
| ADR | ADR-016とADR-054のVerification evidence、README |

`pg-host.mjs`、`pg-list.mjs`、`pg-shadow.mjs`（試験の対象の経路）は変えていない。依存も増やしていない（lockfileの変更なし）。

## 2. 道具（`pg-interleave.mjs`）

### 割込みの方法

- 経路は、アプリのroleの1接続で走らせる。`connect`の`trace`で、各文がサーバから返った後、結果を経路へ返す前に止められる。
- 1つの経路と1つの変更について、場合ごとにtemplateのデータベースを複製する（`CREATE DATABASE ... TEMPLATE`）。場合の間で状態が混ざらない。
  - **old:** 経路だけ。
  - **new:** 変更をcommitしてから、経路。
  - **i番目の後:** 経路をi番目の文の後で止め、別の接続（owner）で変更を走らせる。最後の文（COMMIT）を除く、すべての文について行う。
- 止めた間の変更は、次のどちらかになる。
  - `committed`: そのままcommitした。
  - `blocked`: 経路のロックを待った（`pg_stat_activity`の`wait_event_type = 'Lock'`で見る）。経路を進め、経路の後にcommitする。
- 経路は、traceの外で先に準備できる（`prepare`）。ホストが自分のtransactionの前に判定するのと同じで、書込みの判定や一覧の1ページ目がこれに当たる。
- 場合ごとのデータベースは、そこへの接続がすべてなくなってから消す（§5の1つ目）。

### 判定の規則

各場合の答えを、拒否（何も開示も変更もしない）、oldの答え、newの答え、それ以外（常に違反）に分ける。

| 経路の種類 | 変更が`committed` | 変更が`blocked` |
|---|---|---|
| 書込み（判定を前に持つ） | 拒否だけ | oldか拒否 |
| 読取り（後の文が変更されたデータを読んだ） | 拒否かnew | — |
| 読取り（後の文が読んでいない） | 拒否、old、new | — |

- **書込み:** newの答え自体も拒否でなければならない（判定の後に変わったので）。
- **読取りの「読んだ」:** 変更の`reads`で決める。
  - 行の変更には`readsRow`を使う。IDで行を引く文（`id = $n`、`id = any(...)`）は、そのIDの行だけを見る。ページや範囲の文は、どの行も見うる。
  - IDの列だけを返すSELECT（per_rowの一覧の候補のページ）は、行のデータを読んでいないとみなす。行は、それを読み込む文で判定されるからである。書込みと、失敗した文は読んだとみなす。
  - 失効と有効化には`readsTable`を使う（表の名前）。
- **確認の存在:** 読取りの規則だけでは、判定の後にデータを読み直さない経路（確認のない経路）も通ってしまう。そこで、読取りの経路と変更のそれぞれに、次の場合が1つ以上あることを求める。
  - 経路がそのデータを最初に読んだ後に変更がcommitされた（IDだけの候補の選択は読取りに数えない）。
  - それでも拒否かnewで答えた（確認が捉えた）。
- **ロックの存在:** 書込みでは、`blocked`の場合が1つ以上あることを求める。
- **経路ごとの不変条件（`check`）:** 例えば、shadowの一覧では`plan_mismatch`が記録されないこと。
- **shadowの経路:** 答えは既存ホストのものなので、答えは比べない（`answers: false`）。

## 3. 試験（`interleave.pg.mjs`）

変更は4つ。どれもownerがcommitする。

| 変更 | 内容 |
|---|---|
| ticketの制限 | `restricted = true`、versionを進める（policyがmandatoryで拒否する） |
| ticketの題の変更 | `title`とversionだけが動く（判定は変わらない。lost updateと古い行を見る） |
| roleの削除 | 主体のroleを消す（triggerが主体のepochを進める） |
| policy epochを進める | tenantの`policy_epoch`を1つ進める（有効化のepochの部分） |

結果（6回走らせ、6回ともpass。1回あたり約12秒）。数は「変更の状態:答え」ごとの場合の数。

| 経路 | 制限 | 題の変更 | roleの削除 | policy epoch |
|---|---|---|---|---|
| 更新（`updateTicket`、判定は前） | committed:拒否 4、blocked:old 6 | committed:拒否 4、blocked:old 6 | committed:拒否 3、blocked:old 7 | committed:拒否 3、blocked:old 7 |
| 一覧 batched（`listPage`、2行） | new 4、old 5 | new 4、old 5 | new 5、old 4 | 拒否 5、old 4 |
| 一覧 per_row | new 6、拒否 2、old 6 | new 7、拒否 1、old 6 | new 10、old 4 | 拒否 10、old 4 |
| cursorの後のページ | new 5、old 5 | new 5、old 5 | new 6、old 4 | 拒否 6、old 4 |
| dualの読取り | 拒否 6、old 2 | new 6、old 2 | 拒否 7、old 1 | 拒否 7、old 1 |
| dualの一覧 | new 4、old 5 | new 4、old 5 | new 5、old 4 | 拒否 5、old 4 |
| shadowの一覧（`check`だけ） | 答え 7 | 答え 7 | 答え 7 | 答え 7 |

計268件。読取りのoldは、どれも、変更されたデータを経路が最後に読んだ後に変更がcommitされた場合である。更新では、変更がcommitされた場合はすべて拒否、ロックの後の変更はすべて更新を待った。

### 欠陥注入

対象の経路に欠陥を1つずつ注入し、`interleave.pg.mjs`を走らせた。注入はscratchpadのscriptで行い、各回の後に元のファイルに戻した。最後の`git status`で残りがないことを確かめた。再現は`pnpm run faults -- I3-03a`（`scripts/faults/I3-03a.mjs`、I3-03b）。I3-03cで、一覧とdualの読取りの確認を`pg-recheck.mjs`の呼出しに書き直したので、それに当たる9件の置き換えを合わせた。「一覧のpolicyの確認を2つとも外す」は、`epochConfirmed`に`policyEpoch`を渡さない形にした（I3-03cの記録§4）。検出の数は同じ。

| 欠陥 | 結果 | 失敗した試験 | 検出した規則 |
|---|---|---|---|
| 一覧（batched）の行の確認を外す | 検出 | 3 | 確認の存在 |
| 一覧のepochの確認を外す | 検出 | 4 | 読んだ後のold |
| 一覧（per_row）のページの確認で変化を見ない | 検出 | 1 | 読んだ後のold |
| 一覧（per_row）の確認を2つとも外す（行の読み直しの文ごと） | 検出 | 1 | 確認の存在 |
| 一覧の始めのpolicyの確認を外す | 見逃し（等価） | 0 | — |
| 一覧のpolicyの確認を2つとも外す | 検出 | 3 | 変更が答えを変えない |
| 更新の主体・tenantの`FOR SHARE`を外す | 検出 | 1 | 書込み |
| 更新のticketの`FOR UPDATE`を外す | 検出 | 1 | 書込み |
| 更新のepochの比較を外す | 検出 | 1 | 変更が答えを変えない |
| 更新のversionの比較を外す | 検出 | 1 | 書込みのnewは拒否 |
| dualの読取りの確認を外す | 検出 | 1 | 読んだ後のold |
| dualの読取りの確認からversionを外す | 検出 | 1 | 読んだ後のold |
| shadowの一覧でversionの違う行も比べる | 検出 | 1 | `check`（`plan_mismatch`） |

13件中12件を検出した。見逃しの1件は、欠陥ではなかった。
- 一覧は、ページの後の確認でもpolicyのepochを見て拒否する。
- そのため、1つの変更の下では、始めの確認がなくても答えは変わらない。
- 2つとも外すと検出する（表の次の行）。

**最初の版で見逃した1件:** 更新のversionの比較を外す欠陥である。
- 最初の版は、書込みでも「拒否かnew」を許していた。
- newの答えも欠陥のあるコードで計算されるので、古い判定でのcommitをnewとして通していた。
- 判定を前に持つ書込みは、どの変更の後でも拒否しなければならない。そこで、newの答えも、commitされた場合の答えも、拒否だけを許す形に直した。

**最初の版の誤検出:** per_rowの一覧で、変更の「読んだ」を表の単位で見ていた。そのため、変更されていない別の行の読取りを「読んだ」と数えていた。IDで引く文はそのIDの行だけを見る形（`readsRow`）に直した。

**レビューでの修正（PR #49のCodexの指摘）:** 確認の存在の規則が、per_rowの一覧では弱かった。
- 候補のページの文（IDだけを返す）を、行の最初の読取りに数えていた。
- そのため、その直後に変更をcommitすると、行を読み込む文が新しい行を読み、newで答える。これが「確認が捉えた」場合に数えられていた。
- 結果として、行の読み直し（1行ごとの最終確認とページの後の確認）を文ごと2つとも外しても、検出できなかった（直す前に注入して、見逃しを確かめた）。
- IDの列だけを返すSELECTを読取りに数えない形に直した。各文が返した列の名前を`trace`で受け取って判定する。直した後、この欠陥を検出した（表）。

### 検証

| コマンド | 結果 |
|---|---|
| `pnpm test` | 509件中509件pass（I3-03aの2件を含む）、boundaries ok |
| `pnpm run test:postgres` | 78件中78件pass（I3-03aの6件を含む）。コンテナは残っていない |
| `node packages/plan-kysely/test/run-postgres.mjs --run packages/plan-kysely/test/interleave.pg.mjs`（6回、レビューでの修正の後に3回） | どれも6件pass |
| `pnpm run package:check` | exit 0 |
| `pnpm audit` | 既知の脆弱性なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1/`） | 29件中29件OK |

## 4. 引継ぎ

- **新しい経路の追加:** `explore`に、経路の`run`、拒否、答えの正規化、種類（`read`か`write`）を渡す。
- **既存業務ホストでの使い方:** ホストの経路も、同じ道具で割込みを試せる。ホストの文とtableに合わせて、`reads`を書く。
- **段階2の次:** 欠陥注入のrunnerをリポジトリに入れる（5、I3-03bで済み）。確認の処理を1か所にまとめる（6）。

## 5. 安全上の残余リスク

- **1つの変更だけ:** 場合ごとに変更は1つである。2つの変更の組合せ（例えば、行の変更と失効が別々の文の間に入る）は試していない。そのため、per_rowの一覧の「ページの後の確認」がなくても、1つの行の確認で捉えられる場合は区別できない。
- **文の間だけ:** 割込みは文と文の間である。1つの文の実行中の並行（同じ文が別のtransactionの行を待つ場合など）は、ロックの待ちとして見えるものだけを扱う。
- **policyの有効化はepochだけ:** 変更はtenantの`policy_epoch`を進めるだけで、有効なrevisionは変えない（有効化そのものは`pap.pg.mjs`）。
- **読んだかどうかの判定:** `readsRow`は文の形（`id = $n`、`id = any(...)`）で判定する。それ以外の形で行を引く経路を足すときは、`reads`を見直す必要がある。誤って「読んでいない」と判定すると、その場合では読んだ後のoldを見逃す。
- **データベースの削除:** 場合ごとのデータベースは、接続がなくなるのを待ってから消す。待たずに`with (force)`で消していたときは、閉じかけの接続を切った。続けて4回走らせたうち2回、その接続の誤りで試験が失敗した。
