# RV-05 | 一覧のNULLのversionを拒み、cursorのpolicyRevisionに1以上を求める（DOC-17 R-07、R-12の5）

- 実施日: 2026-12-20 JST
- ブランチ: `fix/rv-05-list-version`（main `e3e03f7`の上）
- 位置付け: [DOC-17](DOC-17-review-findings.md) §5.1の決定の、P2の直しの2つめ（R-07と、R-12の5）。P2なので、レビュアーの再確認は頼まない（DOC-16 §4.1の4）
- 関係: ADR-055（P2: `@accesskit/plan-kysely/list`、P1: `@accesskit/plan-kysely/cursor`）、INV-11（判定の後の確認）、INV-12（一覧と単一の判定の一致）、`policy.schema.json`の`revision`（`minimum: 1`）
- 環境: Node v26.13.0 / darwin-arm64、pnpm 12.23.0、TypeScript 6.0.3、Docker Engine 28.4.0、PostgreSQL 17

## 1. 問題

独立レビュー（[報告](../review/v0.1-independent-review-report.md)）のR-07とR-12の5。DOC-17 §3.1で確かめた。

- **R-07:** `listPage`は、行のversionを`String(row[versionColumn])`でauthorizeに渡していた。NULLのversionは文字列`"null"`になり、authorizeはそれをversionとして受け取った。判定の後の確認（`rowsChanged`）は読んだ値どうしを比べるので、NULLの行はNULLのまま「変わっていない」とされた。`checkListResource`は列の名前と型だけを読み、versionの列がNULLを許すかを見ていなかった。
- **R-12の5:** `@accesskit/plan-kysely/cursor`の`issueCursor`は、`policyRevision`に0を許していた。policyのrevisionは1以上である（`policy.schema.json`）。
- R-07のうち1 MiBのページ（列の大きさを確かめない）は、DOC-17の決定どおり直さず、release noteに書く。

## 2. 変更範囲

| ファイル | 中身 |
|---|---|
| `packages/plan-kysely/src/list.ts` | `versionOf`: 数（整数の列）は10進の文字列、それ以外は読んだまま（NULLもそのまま）authorizeとpresenterの`source`に渡す。`checkListResource`は`is_nullable`も読み、versionの列がNULLを許せば`column_nullable:<列>`を挙げる |
| `packages/plan-kysely/src/cursor.ts` | `issueCursor`は`policyRevision`が1未満なら`TypeError`（`policyRevision is a positive integer`） |
| `packages/plan-kysely/test/list.test.mjs`、`cursor.test.mjs`、`list.pg.mjs` | 試験（§4） |
| `scripts/faults/RV-05.mjs`（新規）、`scripts/faults/I3-04d.mjs`、`test/scripts/fault-injection.test.mjs` | 欠陥注入（§5）。I3-04dの1項目は新しいコードに合わせた（欠陥は同じ） |
| `docs/adr/ADR-055-promoting-postgresql-references.md`、`docs/adr/README.md` | ADR-055の「RV-05で改めたこと」、055の行の証跡 |

契約（contracts/11）、公開の型、`ListPage`の理由の集合、cursorの表を作る文（`cursorTableStatements`）は変えていない。

## 3. 実装

| 行のversion | 前 | 後 |
|---|---|---|
| 文字列（text、bigintを文字列で読んだもの） | そのまま | そのまま |
| 数（integer、smallint） | 10進の文字列 | 10進の文字列 |
| NULL | 文字列`"null"`で判定し、配送した | そのままauthorizeへ。opaque tokenでないので`INVALID_INPUT`、ページは`row_refused` |

- 新しい拒否の理由は足していない。authorizeの入力の検査が拒み、既存の`row_refused`（planが選んだ行をauthorizeが許さない、INV-12）になる。RV-04と同じく、写す側が値を作らずに、判定に任せる。
- `checkListResource`は、起動時に`column_nullable:<versionの列>`を挙げる。ホストは問題が1つでもあれば一覧のrouteを拒む（ADR-055）。列が後からNULLを許すように変えられても、実行時の拒否が残る。
- `issueCursor`の検査は、`policyRef.revision`（compilePolicyがpolicyの`revision`と同じで、schemaにより1以上と確かめたもの）から来る値には影響しない。cursorの表の`policy_revision`の列は変えていない。

## 4. 試験

| 試験 | 確かめること |
|---|---|
| DBなし「RV-05 (DOC-17 R-07): a row whose version is NULL (or not an opaque token) refuses the page…」 | 2行目のversionがnull・undefined・空文字・trueなら、ページは`row_refused`で、確認の文を送らない。versionが数7ならpresenterの`source.version`は`'7'`、bigintを文字列で読んだ`'9007199254740993'`はそのまま |
| DBなし「issueCursor refuses a malformed record…」 | `policyRevision`の0を拒む（-1・'3'・1.5に足した）。0のときの文言は`policyRevision is a positive integer` |
| 実PostgreSQL「I3-04b checkListResource…」 | versionの列が`bigint`でNULLを許す表（RLSあり、アプリのroleにselect）は`column_nullable:version`を挙げ、`column_type`・`column_missing`は挙げない |

- `pnpm test`は753件（RV-04の752件に1件を足した）。`pnpm run test:postgres`は91件（件数は同じ。既存の試験に確かめを足した）。

## 5. 欠陥注入

`node scripts/fault-injection.mjs <ID> --allow-dirty --json <file>`。各一覧のbaselineはpassした。

| 一覧 | 結果 |
|---|---|
| RV-05（新規、6件。段: build、list+cursor.test、list.pg） | 6/6を検出 |
| I3-04d（1項目を新しいコードに合わせた） | 25/25を検出 |

| # | 欠陥 | 結果 |
|---|---|---|
| 1 | versionをStringにする（直す前） | 検出（list+cursor.test） |
| 2 | ないversion（undefined）を文字列にする | 検出（list+cursor.test） |
| 3 | 数のversionを文字列にしない | 検出（list+cursor.test 2件） |
| 4 | NULLを許すversion列を見ない | 検出（list.pg） |
| 5 | is_nullableを読まない | 検出（list.pg） |
| 6 | policyRevisionの0を許す（直す前） | 検出（list+cursor.test） |

- 最初の版の2は「NULLのversionを空文字にする」だった。空文字もopaque tokenでないので、authorizeが同じく拒み、振る舞いは変わらない（検出されなかった）。同値の欠陥なので、振る舞いの変わる2（undefinedを文字列`"undefined"`にする）に替えて、一覧全体を流し直した。

## 6. 確かめたこと

| コマンド | 結果 |
|---|---|
| `pnpm test` | 753/753 pass |
| `pnpm run test:postgres` | 91/91 pass |
| `pnpm run package:check` | pass |
| 欠陥注入 RV-05・I3-04d | §5 |
| `cd docs/plan/v0.1 && shasum -a 256 -c MANIFEST.sha256` | 29件OK |
| `git diff --check` | 問題なし |

## 7. 安全上の残余リスク

- NULLのversionの行が1つあれば、その行を含むページはいつも`row_refused`になる。拒否する側に倒れる。起動時の`checkListResource`が列の形を先に止める。
- 1 MiBのページ（列の大きさを確かめない）はrelease noteに書く（DOC-17の決定）。
- 既に発行されたcursorの`policy_revision`が0の記録は、planの`policyRef.revision`（1以上）と一致しないので、次のページで`invalid_cursor`になる。

## 8. 次

- RV-06（R-08、R-09）。
