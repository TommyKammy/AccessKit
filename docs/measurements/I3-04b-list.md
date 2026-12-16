# I3-04b | 一覧の1ページと判定の後の確認を製品APIに上げる（`@accesskit/plan-kysely/list`）

- 実施日: 2026-12-16 JST
- ブランチ: `i3/04b-list`（main `044cdd9`の上）
- 位置付け: 改善計画 段階3。ADR-055（accepted、2026-12-16）のP2
- 受入（ADR-055 §1・§3・§5）:
  - 試験側の参照実装を、意味を変えずに製品APIへ上げる。
    - `pg-recheck.mjs`（I3-03c）
    - `pg-list.mjs`のbatched（I3-01d）
  - ホストへの依存は、次の形で受け取る。
    - 業務の表: 検査できる名前と`PlanMapping`の記述子
    - 主体のsnapshot: 契約の狭い関数
  - 前提（列、RLS）を、起動時の検査関数で確かめられる。
  - 実PostgreSQLの試験が、製品APIの上で同じに通る。
  - 移したコードを書き換える欠陥注入を、`src/`を対象に書き直し、すべて検出されることを確かめる。
- 関係: ADR-055、ADR-037、ADR-039、ADR-054、ADR-016、INV-11、INV-12、INV-14
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Kysely 0.29.9、pg 8.23.1（試験だけ）、PostgreSQL 17.12（使い捨てのdocker container、digest固定）

## 1. 変更範囲

| ファイル | 内容 |
|---|---|
| `packages/plan-kysely/src/list.ts`（新規） | 一覧の1ページと判定の後の確認（§2）。subpath `./list` |
| `packages/plan-kysely/package.json`、`src/index.ts` | `exports`に`./list`、説明、冒頭の注記（rootの公開APIは変えない） |
| `packages/plan-kysely/test/pg-recheck.mjs` | 削除（製品へ移した） |
| `packages/plan-kysely/test/pg-host.mjs` | 参照ホストの記述子`TICKET_RESOURCE`と、主体の読み方`TICKET_PRINCIPALS` |
| `packages/plan-kysely/test/pg-list.mjs` | batchedは製品の`listPage`を呼ぶ。per_rowは比較の相手として試験側に残す（ADR-055 §3） |
| `test/pg-shadow.mjs`、`pg-compare.mjs`、`recheck.pg.mjs` | 確認と`policyHolds`を製品APIから読む |
| `packages/plan-kysely/test/list.test.mjs`（新規、8件） | DBなしの試験（§3） |
| `packages/plan-kysely/test/list.pg.mjs` | 実PostgreSQLの試験を2件足した（§3） |
| `scripts/faults/I3-04b.mjs`（新規） | 欠陥注入の一覧（§4） |
| `scripts/faults/I3-03c.mjs`、`I3-03a.mjs`、`I3-02a.mjs` | 移したコードの欠陥を`src/list.ts`を対象に書き直し、最初に束ね直す（§4） |
| `scripts/package-check.mjs`、`test/consumer/app.mjs`、`test/consumer/plan-kysely.ts` | `./list`のentry、束、公開APIと型の確認。`@accesskit/core`をruntime peerにした |
| `test/scripts/fault-injection.test.mjs` | 一覧のidにI3-04b |
| `docs/adr/ADR-055-…`、`docs/adr/README.md`、`docs/measurements/I3-02a-…`・`I3-03a-…`・`I3-03c-…` | 証拠と、移したことの追記 |

## 2. 製品API（`@accesskit/plan-kysely/list`）

ホストが渡すもの:

| 名前 | 内容 |
|---|---|
| `ListResource` | `{ table, subjectType, mapping, versionColumn, fieldColumns, filters }`。名前は`COLUMN`で検査し、Kyselyで引用する |
| `PrincipalSource` | `snapshotOf(trx, principalId, tenantId)`（同じtransactionで1文）と、任意の`policyHolds(snapshot, policyEpoch)` |

関数:

| 関数 | 意味 |
|---|---|
| `listPage(db, resource, principals, request)` | 1ページ。READ COMMITTEDの1つのtransactionで、tenantの認可文脈の中で読む。batchedだけ |
| `rowsChanged(t, resource, { tenantId, rows, filters })` | 判定した行を1文で読み直す。消えた・versionが違う・filterに合わない行があれば`true`。行がなければ文を出さない |
| `epochConfirmed(t, principals, { tenantId, principalId, accessEpoch, policyEpoch })` | snapshotを読み直す。`held`・`policy_changed`・`changed` |
| `policyHolds(snapshot, policyEpoch)` | 既定の判定。参照ホストの合成epoch `t<policy epoch>.p<principal epoch>`（ADR-016） |
| `checkListResource(db, resource, { schema })` | 起動時の検査。`checkMapping`（encoding、列と型）、versionとfieldの列（versionは整数か文字列の型）、`checkRls` |

`pg-recheck.mjs`・`pg-list.mjs`（batched）と同じにした点:
- **確認の順（INV-11）:** 行のversionとfilter、その後にepoch。
- **policyが変わったとき:** ページの前でも確認でも`policy_changed`にし、同じpolicyでやり直さない。
- **やり直し:** 変化があれば1回だけやり直し、その後は`stale`。
- **planと判定が食い違ったとき:** planが選んだ行を`authorize`が許可しなければ、ページを拒否する（`row_refused`、INV-12）。後から行を除くことはしない。
- **dual（ADR-054）:** 既存ホストの条件`host`はLIMITの前にANDし、cursorを束縛する（`+host`）。`hostReadFields`はfieldを重ねる。
- **cursor:** `./cursor`に置き、tenant・主体・plan・epoch・filterに束縛する。
- **1ページの文の数:** ページの大きさによらず一定（最初のページ10、次のページ11）。I3-01dの文の数の試験が、製品APIの上で同じに通る。

変えた点:
- **ホストの名前:** 表・列・subject type・tenantのsettingは、記述子と引数で受け取る。不正なら、問い合わせる前に`TypeError`にする。
- **filterの値:** 文字列に加えて、整数と真偽値も受け取る。型が属性と違う値は、ページの句（`pageOf`）が`filter_value`で拒否する。
- **読み直す列:** `rowsChanged`が読む列を、判定に使う列（tenant、ID、version、mappingの属性）に限った。
- **起動時の検査:** `checkListResource`を足した。

試験側に残したもの（ADR-055 §3・§4）:
- per_rowの読み方。I3-01dで測った、SQLiteのホストの形との比較の相手である。
- 参照のschemaとindex・統計（`LIST_SCHEMA`）。
- 更新のtransaction（`updateTicket`）。
- shadow・比較（`pg-shadow.mjs`・`pg-compare.mjs`）。

## 3. 試験

**DBなし（`list.test.mjs`、8件、`pnpm test`の一部）。**
- 文を送る先は、接続しないdriverである。台本で答え、送られた文をKyselyのlogで取る。
- 主体のsnapshotは、ホストと同じく関数で渡す。

確かめたこと:
- **`policyHolds`:** epochの数の全体で比べる（`t12.`は`t1.`ではない）。
- **`rowsChanged`:**
  - ホストの名前（`support_cases`、`case_id`、`rev`など）で、1文になる。
  - 消えた行、versionが違う行、filterに合わない行を、変化とみなす。
  - versionは、読んだ値のまま比べる（数の`3`と文字列の`'3'`は違う）。
  - 行がなければ、文を出さない。
  - 不正な記述子・引数は、問い合わせずに`TypeError`になる。
- **`epochConfirmed`:**
  - `held`・`changed`（epochが違う、主体がない）・`policy_changed`（policyのepochを渡したときだけ）。
  - ホストの`policyHolds`を使う。
- **`listPage`:**
  - 最初のページの文: 文脈、ページ、行の読み直しの順。snapshotは2回読む（判定とその確認）。
  - 1行多く読む（次のページがあるかを知るため）。
  - filter・既存ホストの条件・tenantのsettingが、文に反映される。
  - 許可されない行があれば`row_refused`になり、確認の文を出さない。
  - やり直し: epochが1回だけ変われば`retried`、変わり続ければ`stale`、行のversionが変われば`stale`。
  - policyのepochが変わった: ページの途中でも前でも、その場で`policy_changed`。前のときは文脈の1文だけ。
  - 主体がない: `empty`（`NO_PRINCIPAL`）。
  - handleの形でないcursor: 問い合わせずに`unknown`。
  - 不正な要求は、問い合わせずに`TypeError`。許可されないfilterは`unsupported`（`filter`）。
- **`checkListResource`:** 不正な記述子は、問い合わせずに問題として列挙する。

**実PostgreSQL（`list.pg.mjs`、2件を追加）。**
- **`checkListResource`:**
  - 返答に使うroleで、参照ホストの`tickets`が`ok`になる。
  - 所有者（superuser）で`role_superuser`が出る。
  - ないversion列・field列、ない表、不正な名前・filterが、問題として列挙される。
  - version列がtimestampの表で`column_type`が出る（PR #58のレビュー）。node-postgresはtimestampを読むたびに新しい`Date`にするので、読んだ値のままの比較が一致せず、どのページも`stale`になる。
- **ホストが名付けた表（`support_cases`）:**
  - 列の名前もホストのもの（`org_id`、`case_id`、`rev`、`assignee`、`state`、`subject`など）で、`tickets`と同じ行を入れた。
  - 製品の`listPage`で、3つの場合（agent、filterつきのagent、employee）を最後のページまでたどった。
  - どの場合も、ページ・item・順・cursorの継続が`tickets`と同じで、`authorize`が許可する行とちょうど一致した。
  - 表自身のRLSで、別のtenantの文脈からは、そのtenantの行だけが見える。

**既存の試験。** 次の試験は、件数・答え・文の数を変えずに、製品APIの上で通った。
- 一覧（`list.pg.mjs`、両方のmode）
- 確認（`recheck.pg.mjs`）
- 割込み（`interleave.pg.mjs`）
- shadowとdual（`shadow.pg.mjs`）

## 4. 欠陥注入

一覧はTypeScriptの`src/list.ts`を書き換えるので、最初のstageで束ね直し、`after`で戻したsourceから束ね直す（I3-04aと同じ）。どの欠陥も、束ね直し（build）では止まらず、試験で検出された。

**移したコードの欠陥（書き直した一覧）。** ADR-055 §5は、移したコードを書き換える欠陥を、I3-02aの1件、I3-03aの8件、I3-03cの9件としていた。実際に`src/list.ts`へ書き直したのは次のとおりである。
- **I3-03c:** 8件（一覧の件数は8件で、ADR-055の9件は数え違い）
- **I3-03a:** 4件（書換え5か所）。ADR-055の「8件」は、一覧に関わる書換えの数（8か所）である。そのうち、per_rowに固有の2件（書換え3か所）は、試験側の`pg-list.mjs`のままである。
- **I3-02a:** 1件（dualの一覧のcursorの束縛）

| 一覧 | stage | 結果 |
|---|---|---|
| `pnpm run faults -- I3-03c` | build → test:postgres | 8件中8件を検出 |
| `pnpm run faults -- I3-03a` | build → interleave.pg | 12件中12件を検出。同値1件（一覧の始めのpolicyの確認。I3-03aの時点から同値）。per_rowの2件も検出 |
| `pnpm run faults -- I3-02a` | build → shadow.pg | 19件中19件を検出。同値1件（I3-02aの時点から同値） |

**新しい欠陥（`pnpm run faults -- I3-04b`）。** stage: build → `list.test.mjs` → `list.pg.mjs` → `shadow.pg.mjs`。

| 欠陥 | 検出したstage |
|---|---|
| 許可されない行を拒否せずに飛ばす | list.test |
| 既存ホストのfieldを重ねない | shadow.pg |
| itemを表にあるfieldに限らない | list.test |
| 変化の後にやり直さない | list.test |
| 2回より多くやり直す | list.test |
| 1行多く読まない | list.test |
| cursorの位置をページの最初の行にする | list.pg |
| 表の名前を確かめない | list.test |
| 列の名前を確かめない | list.test |
| filterの値の型を確かめない | list.test |
| tenantのsettingの名前を使わない | list.test |
| 行の確認で表のtenantを条件にしない | list.test |
| epochの確認でホストのpolicyHoldsを使わない | list.test |
| 起動時の検査でversionとfieldの列を確かめない | list.pg |
| 起動時の検査でversion列の型を確かめない（PR #58のレビューの後に追加） | list.pg |
| 起動時の検査でRLSを確かめない | list.pg |

**16件中16件を検出した**（同値0件。PR #58のレビューの後に1件を足し、一覧を走らせ直した）。
- 最初の実行では、「2回より多くやり直す」を見逃した。この欠陥はループの上限だけを3にしていた。やり直すかどうかは`attempt === 0`が決めるので、上限だけでは答えが変わらない（同値）。
- そこで、上限とやり直しの条件の両方を変える欠陥に書き直した。書き直した一覧を走らせ直し、15件すべてを検出した。
- 表は、最初に検出したstageを示す（runnerは最初に失敗したstageで止まる）。

## 5. 検証

| コマンド | 結果 |
|---|---|
| `pnpm test`（typecheck、`check:generated`、`check:boundaries`、DBなしの全試験） | 530件中530件pass（522件に、`list.test.mjs`の8件を足した） |
| `pnpm run test:postgres`（実PostgreSQL 17.12） | 84件中84件pass（82件に、`list.pg.mjs`の2件を足した） |
| 欠陥注入（`--allow-dirty`、commit前の作業ツリーで実行） | I3-04b 16/16、I3-03c 8/8、I3-03a 12/12（同値1）、I3-02a 19/19（同値1）。どれもbaselineがpassし、終了後に`after`で束ね直した |
| `pnpm run package:check` | exit 0。tarballのentryは`index`・`cursor`・`list`。束（gzip）: rootだけ11,606 B（変わらない）、`./cursor` 12,421 B、`./list` 18,349 B（`@accesskit/core`・Kyselyを含む）。consumerで公開APIと型を確認 |
| `pnpm audit` | 既知の脆弱性なし |
| `shasum -a 256 -c MANIFEST.sha256`（`docs/plan/v0.1/`） | 29件中29件OK |
| `pnpm-lock.yaml` | 変更なし |
| 試験の後のcontainer（`org.accesskit.owner`のlabel） | 0件 |

- **benchは実行していない:** `bench/list.mjs`と`bench/shadow.mjs`は、`pg-list.mjs`の公開する名前（`listPage`、`LIST_SCHEMA`、`TICKET_FILTERS`）が変わらないので、手を入れていない。10万行のbenchは実行していない。
- **`@accesskit/core`をruntime peerにした:** `./list`は`authorize`と`planAccess`を呼ぶ。coreはpeerのまま（ホストの1つのinstance）で、`dependencies`には入れない。

## 6. 引継ぎ

- **ADR-055のP1・P2は済んだ。** P3の候補（receiptとoutbox、観測の集計）は、ADR-055 §4のとおり、P1・P2の後にPOが決める。
- **per_rowの扱い:** per_rowは試験側に残る。epochとpolicyの確認は、per_rowでは`pg-list.mjs`に複製されている。欠陥注入は、そのうちper_rowに固有の2件だけを持つ（§4）。

## 7. 安全上の残余リスク

- **ホストの`snapshotOf`:** 確認は、`snapshotOf`の読みと同じだけ新しい。同じtransactionで1文で読むことは、文書にし、参照ホストで確かめた。ホスト自身の`snapshotOf`は、ホストが確かめる（ADR-055 Security invariants）。
- **versionの意味:** 行が変わるたびにversionが動くことは、ホストの表の責任である。参照ホストでは、triggerで確かめている。`checkListResource`は、列があることと、その型（整数か文字列）だけを確かめ、versionが動くかどうかは確かめない。
- **`policyHolds`の既定:** 既定の判定は、参照ホストの合成epochの形を前提にする。別の形のepochを持つホストは、自分の`policyHolds`を渡す必要がある。渡さなければ、policyの変化をいつも`policy_changed`とみなし、一覧は返らない（閉じる側に倒れる）。
- **filterの値:** 文字列以外の値も受け取るようにした。型の違う値は`pageOf`が拒否する。
