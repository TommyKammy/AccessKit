# I1-02a | SQLiteのplan adapterと、driverが変えて送る文字列（孤立surrogate・NUL）

- 実施日: 2026-12-07 JST
- 起点: I3-01a（PR #37）の引継ぎ §7 #6。PostgreSQLのadapter（`packages/plan-kysely`）では、planの文字列の孤立surrogateとNULをunsupportedにした。reference hostのSQLiteのadapter（`examples/reference-host/src/plan-sql.mjs`）に同じ食い違いがあるかを確かめる
- 関係するINV: I02 / INV-12（planのSQLが選ぶ行は、行ごとの`authorize`が許す行と一致する。表せないplanはunsupportedにし、広いqueryにしない）
- 環境: Node v26.13.0 / darwin-arm64、`node:sqlite`（同梱SQLite）、fast-check 4.10.3

## 1. 結論

| 文字列 | node:sqliteの束縛 | 食い違い | 対応 |
|---|---|---|---|
| 孤立surrogate（例 `'\ud800'`） | UTF-8にするときU+FFFD（`EF BF BD`）に置き換わる | **ある**。`status = '\ud800'`が、保存値U+FFFDの行を選ぶ。`authorize`は`'�' === '\ud800'`をfalseとし、その行を拒否する | unsupportedにした（§3） |
| NUL（例 `'a\u0000b'`） | そのまま渡る（`hex(?)`は`610062`）。BINARYの比較は長さとbytesで、NULで切れない | **ない**。NULを含む保存値は、両方の経路でerrorの行（WHERE句の妥当性の部分、`snapshot.mjs`）なので、NULを含む条件の値と等しい有効な行はない。位置（`id > ?`）も、IDが可視ASCIIなので、JSの比較とbytesの比較が一致する | 変更しない。実SQLiteの試験で一致を確かめた（§2） |

PostgreSQLがNULを拒否するのはtext型の制約で、SQLiteにはその制約がない。したがって、NULの扱いは2つのadapterで異なる。NULを含むplanも、PostgreSQLと同じくunsupportedにそろえるかどうかは、POの判断に残す（§5）。

## 2. 確認（実行したもの）

**driverの挙動（`node:sqlite`の`:memory:`）:**

- `SELECT hex(?)`: `'\ud800'`と`'\udfff'`は`EFBFBD`、`'\u{1F600}'`（対のsurrogate）は`F09F9880`、`'a\u0000b'`は`610062`。
- `'\ud800' = '�' COLLATE BINARY`は1、`'\udfff' = '\ud800'`も1。`'a\u0000b' = 'a'`は0。
- 保存した`'\ud800'`は、読み戻すとU+FFFDになる。

**planAccessからの再現（修正前）:** `compilePolicy`は、grantの条件`{ field: 'status', op: 'eq', value: '\ud800' }`を受け付ける。`planAccess`はその値をそのままplanに入れる（`status: 'ok'`）。`status`がU+FFFDの行を持つ表で、修正前の`whereOf`のWHERE句はその行を選び、`authorize`はdenyだった。主体のIDやtenantに孤立surrogateやNULがあると、`planAccess`は`INVALID_INPUT`を返す。

**NUL:** grantの`in`の値、denyの値、`after`、filterの値にNULを入れた4例で、`pageQueryOf`の選ぶ行が、`authorize`が許しfilter・位置の条件を満たす行と一致した。

## 3. 変更

| 対象 | 内容 |
|---|---|
| `examples/reference-host/src/plan-sql.mjs` | `wellFormed(s)`（`String.prototype.isWellFormed`）を加えた。整形式のUnicodeでない文字列は、grant・denyの値（`bind`）、tenant、filterの値、keysetの位置で、unsupportedにする。理由名はPostgreSQLのadapterと同じ（`grant_condition`、`deny_condition`、`tenant`、`filter_value`、`position`）。tenantが文字列でないplanも`tenant`にした |
| `examples/reference-host/test/plan-sql.property.test.mjs`（2件追加） | 孤立surrogate: driverの挙動、`compilePolicy`→`planAccess`のplanでの`grant_condition`、denyの`deny_condition`、filterの`filter_value`（U+FFFDそのもののfilterは正しく答える）、位置の`position`、tenantの`tenant`、`in`の中と逆順の対、対のsurrogateは答えて`authorize`と一致すること。NUL: driverの挙動と、上の4例の一致 |

新しい依存はない。契約・fixtureの変更はない。

tenantと位置は、いまの経路では食い違いにならない（`planAccess`がそのtenantを拒否し、IDは可視ASCIIだけなので、`id > ?`の結果はU+FFFDに置き換わっても変わらない）。それでも、adapterはその前提に頼らず、PostgreSQLのadapterと同じく拒否する。

## 4. 検証

| コマンド | 結果 |
|---|---|
| 修正前に `AK_RUNS=200 node --test test/plan-sql.property.test.mjs`（`examples/reference-host`で） | 孤立surrogateの試験が失敗（WHERE句が`'\ud800'`を束縛して`ok`）。NULの試験は成功。pass 4 / fail 1 |
| 修正後に同じコマンド | pass 5 / fail 0 |
| 故障注入（1行ずつ戻す）: `bind`の`wellFormed(v)`を外す / tenantの検査を外す / `after`の検査を外す | それぞれ、孤立surrogateの試験が失敗（pass 4 / fail 1）。3つとも検出 |
| `pnpm test`（リポジトリの根で。typecheck、生成物・境界の検査を含む） | 成功。main `5fda3a1`（PR #37のマージ後）の上で tests 500 / pass 500 / fail 0（追加の2件を含む） |

## 5. 引継ぎ

| # | 内容 | 先 |
|---|---|---|
| 1 | NULを含むplanを、SQLiteでもunsupportedにしてPostgreSQLとそろえるか（いまは、SQLiteでは答えが正しいので受け付けている。そろえると、NULを値に持つdenyのあるpolicyでは一覧が404になる） | PO |
| 2 | `compilePolicy`が孤立surrogateを含む条件の値を受け付ける。どの有効な保存値とも`===`で等しくならないので、policyの検証で拒否する選択肢がある（coreの変更、契約の差分） | 別Issue |

## 6. 安全上の残余リスク

- 孤立surrogateの検査は、adapterに入る文字列だけを対象にする。host側の条件（`host.sql`・`host.params`、`host-authz.mjs`）は、hostが書くもので、この変更では検査していない。
