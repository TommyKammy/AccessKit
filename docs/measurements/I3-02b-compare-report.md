# I3-02b | 比較の報告（PostgreSQL）

- 実施日: 2026-12-14 JST
- ブランチ: `i3/02b-compare-report`（main `72215b2`の上）
- 位置付け: I3-02の2つ目のdelta。ADR-054 §5の3（shadowからdualへ進む判断の材料）を確かめる道具が、SQLiteの参照ホストの`compareAccess`（I1-08c）しかなかった。それをPostgreSQLの参照実装に移す
- 受入: tenant・主体・actionごとに、全行でAccessKitと既存ホストを比べる報告が、行ごとの独立の計算と一致すること。読取りでは、両側の一覧の形と行の形の一致を報告すること。報告の途中のcommitで結果が変わらず、報告が何も書かないこと。値を含まないこと
- 置き場所: 製品APIは増やさない。試験側の参照実装（`pg-compare.mjs`）。既存業務ホストはその形に従う
- 関係: ADR-054（§6を追加）、ADR-045 §4、INV-01、INV-12、INV-14
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Kysely 0.29.9、pg 8.23.1（試験だけ）、PostgreSQL 17.12（公式イメージ、I3-01aと同じdigest）

## 1. 変更範囲

| 対象 | 内容 |
|---|---|
| `packages/plan-kysely/test/pg-compare.mjs`（新規） | 比較の報告`compareAccess`（§2） |
| `packages/plan-kysely/test/compare.pg.mjs`（新規、5件） | §3 |
| ADR | ADR-054（§6、Verification evidence）、README |

製品パッケージ（`src/`）、契約、fixtureは変えていない。依存も増やしていない（lockfileの変更なし）。

## 2. 報告の形（`pg-compare.mjs`）

入力は、tenant、主体、action、tenantの有効なpolicy（compile済み）とそれを読んだtenantのpolicy epoch、既存ホストの認可（`check`、`listClause`、任意の`fields`）。

SQLiteの報告との違い:

| 点 | SQLite（I1-08c） | PostgreSQL（I3-02b） |
|---|---|---|
| 状態 | 読取り専用で開いたDBで、文ごと | 1つのREPEATABLE READ・READ ONLYのtransaction。すべての文が同じsnapshotを見る |
| tenant | tenantの条件 | tenantの条件と、tenantのsession（RLS）の両方 |
| 何に対する報告か | なし | policyのref（ID・revision・digest）、tenantのpolicy epoch、主体のaccess epoch。epochが違えば`policy_changed` |
| 既存ホストの`check`の失敗 | 例外は`error` | 例外も、失敗した文も`error`。文はsavepointの下で行い、報告を続ける。savepointは成功・失敗のどちらでも解放し、入れ子を残さない |
| field集合（D17） | なし | 両方が許す行について、片側だけのfieldの名前の組ごとに行の数とID |
| IDの一覧 | 全件 | 件数は全件、IDはそれぞれ最大`maxIds`件（既定1000）と`truncated` |

報告の項目は、ID・結果（理由コード）・fieldの名前・件数だけで、値を含まない（INV-14）。

## 3. 試験（`pnpm run test:postgres`、70件中70件pass。うちI3-02bの新規5件）

### `compare.pg.mjs`（5件）

| 試験 | 確かめること |
|---|---|
| 独立の計算との一致 | 4人の主体 × 読取りと更新。報告は、所有者の接続で行ごとに`authorize`と既存ホストの`check`を比べた結果と、次の点で一致する: 件数、両側の結果ごとの件数、片側だけのID（ID順）、field集合の組とID、`asOf`。読取りでは両側の`listConsistent`がtrue、更新では一覧の形がない。値がない。代役の差異の種類（agentのrestrictedは既存ホストだけ、auditorはAccessKitだけ、agentの`internalNote`、L1の`status`、employeeの割当て）がそれぞれ出る |
| 既存ホストの2つの形の不一致と失敗 | 割当てを外した一覧の条件では、`listConsistent.host`がfalseで、`hostRowOnly`が割り当てた行（自分の物でない`t-001`）。`check`の例外・失敗した文（`select 1 / 0`）・未知の値は、該当する行だけ`error`と数え、報告は最後まで進む |
| 1つの状態 | 報告がtenantの行を読んだ直後に、別の接続でticketを閉じ、割当てを追加してcommitする。報告は、変更の前に取った報告と完全に同じ。変更の後の報告では、access epochが進み、割当てが既存ホストだけの行に出て、両側の一覧の形は一致している |
| READ ONLY | 所有者の接続（書込みの権限がある）で、書き込もうとする`check`を渡す。全行が`error`で、何も書かれていない |
| 上限と拒否 | `maxIds: 2`で、件数は全件のまま、IDは2件で`truncated`。不正な`maxIds`は例外。知らない主体は`no_principal`、違うpolicy epochは`policy_changed`。org-bの報告はorg-bの5行だけ。RLSを迂回する所有者の接続でも、報告はorg-aの行だけで、アプリの接続の報告と同じ |

## 4. 欠陥注入

`pg-compare.mjs`に欠陥を1つずつ注入し、`compare.pg.mjs`を走らせた（`node packages/plan-kysely/test/run-postgres.mjs --run packages/plan-kysely/test/compare.pg.mjs`）。11件すべてを検出した。

| 欠陥 | 失敗した試験の数 |
|---|---|
| REPEATABLE READをREAD COMMITTEDにする | 1 |
| READ ONLYを外す | 1 |
| 既存ホストの`check`のsavepointを外す | 2 |
| 既存ホストの未知の結果を`deny`と数える | 2 |
| field集合を比べない | 1 |
| planの句を使わずにtenantの全行を一覧の形にする | 3 |
| 既存ホストの一覧の形を片方向だけ比べる | 1 |
| policy epochを確かめない | 1 |
| IDの一覧に上限を付けない | 1 |
| 件数を上限つきの一覧から数える | 1 |
| tenantの行の文からtenantの条件を外す | 1 |

最後の欠陥は、最初は検出されなかった。試験の報告がアプリの接続（RLS）で走り、RLSが他のtenantの行を隠したためである。運用者の接続はRLSを迂回しうるので、所有者の接続での報告の試験を足し、検出することを確かめた。最初の10件は、その試験を足す前の4件の試験に対して注入した。

注入はscratchpadのscriptで行い、各回の後に元のファイルに戻した。最後の`git status`で、注入の残りがないことを確かめた。

**再現（I3-03b）:** `pnpm run faults -- I3-02b`（`scripts/faults/I3-02b.mjs`）。I3-03bの時点で、11件すべてを検出した。I3-03cで、policy epochの判定を`policyHolds`に書き直したので、それに当たる1件の置き換えを合わせた（検出の数は同じ）。

## 5. 検証

| コマンド | 結果 |
|---|---|
| `pnpm run test:postgres` | 70件中70件pass（I3-02aの14件とI3-02bの5件を含む）。コンテナは残っていない |

## 6. 引継ぎ

- 既存業務ホストでは、型とactionごとに、この報告を対象の主体（roleごとの代表と、差異の記録に出た主体）について走らせる。ADR-054 §5の3の材料にする。
- 報告は行ごとに`check`を呼ぶ（既存ホストの規則が表を読むなら、行ごとに文が出る）。大きなtenantでは時間がかかる。報告のtransactionは長く開くので、replicaか、業務の少ない時間に走らせる。時間は既存業務ホストで測る。
- 改善計画の次の項目: shadowの遅延の計測（ADR-054の残余リスク）。

## 7. 安全上の残余リスク

- **長いtransaction:** REPEATABLE READのtransactionを報告の間ずっと開くので、その間、古い行の版の回収（vacuum）が遅れる。大きなtenantでは影響しうる（測っていない）。
- **planの句と`authorize`の不一致を作れない:** この試験のpolicyとmappingでは、両者は常に一致する（I3-01aの性質試験）。`listConsistent.accesskit`がfalseになる場合は、欠陥注入（planの句を外す）でしか確かめていない。
- **1つの主体ずつ:** 報告は主体ごとである。どの主体を選ぶかは運用者が決める。選ばなかった主体の差異は見えない。
- **ADR-054はproposed:** 採否はPOが決める。
