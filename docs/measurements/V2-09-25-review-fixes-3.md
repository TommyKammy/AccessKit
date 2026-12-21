# V2-09〜V2-25　R-07・R-08の修正記録（2026-12-21 JST）

[前回の修正](V2-09-25-review-fixes-2.md)を含む再レビュー対象はツリー `4cf1ca7d37ca6d2aad79f11587951d9d1b5d932b`。両指摘を修正前に再現し、次の回帰試験を追加した。

## R-07　検証用Schemaの公開型

修正前の[利用側型試験](../../test/consumer/app.ts)では、検証ノードの `type` を `'string'`、`[Kind]` を `'String'` に固定する代入が通った。実行時は `pattern` 付き文字列の `type` が未定義で、`[Kind]` は `'Intersect'` だった。

[コンパイル済み契約](../../packages/contract/src/resource.ts)では、`readSchema` の文字列項目が `TString` と `TIntersect<[TString, TRegExp]>` のどちらにもなり得ることを、オブジェクト、配列、共用体の内側まで型に反映した。配布物のstrict型検査で、判別前に固定する代入を拒否し、`[Kind]` での絞り込みを受理した。`Static` の文字列・null・省略可否・読取専用の区別を維持し、`Type.Required` の適用後は読取専用の省略可能項目も必須になる。項目型を参照する利用側には `index` を使う[移行手順](../plan/v2-11/public-api.md)を記載した。

## R-08　派生Schemaと別インスタンスでの制約の復元

修正前は `Type.Partial` でコピーされた項目に `stripAkMeta` を使うと、内部の `allOf` と `type: 'RegExp'` が残った。[変換処理](../../packages/contract/src/schema.ts)は文字列の元制約だけを凍結し、TypeBoxがコピーする版付きの共通シンボルに保持する。必須項目は派生先の指定に従う。内部SchemaをJSON化するとシンボルは失われる。変換はJSON化の前に行い、外部向けには非公開項目を除外した `publicSchemas` を使う。[定義用API](../plan/v2-14/contract.md)に手順を記載した。

- [回帰試験](../../test/contracts/v2-14-structure.test.mjs)で `Type.Partial` と `Type.Required` の必須項目、元の長さ・パターン、分類と内部表現の除去を確認した。[配布物の実行試験](../../test/consumer/app.mjs)では同じパッケージを2か所に置き、一方で生成したSchemaとその派生を他方で変換した。
- 追加の合成試験では、Ticketの読取と4種類の派生（Partial、Required、Pick、Omit）を別インスタンスで変換し、タイトルの省略、制御文字、絵文字200・201文字など40件を検査した。配列内のnullableな文字列と読取専用の省略可能項目を組み合わせた60件も、Ajv、TypeBoxの `Value.Check` と `TypeCompiler` がすべて期待値に一致した。

## 検証条件と結果

macOS arm64、Node 26.13.0、pnpm 12.23.0。`9ab6c7593464ea47eb863b085d05a7c498962d6a` からの累積コード・試験13ファイルを `git diff --binary -- examples packages scripts test` で取得したSHA-256は `91254738923e85cf8e21b4eddae644fc3a044781d2507c2efd954ef343e95724`。旧3経路を除く5つのcheckoutで同じ差分を使い、`pnpm install --offline --ignore-scripts --frozen-lockfile` を実行。合成データ、loopbackと使い捨てDBを使用した。

- `pnpm run test` は `AK_SEED=20261203 AK_RUNS=2000` と `AK_SEED=20261220 AK_RUNS=500` で各912件成功。失敗・省略0。型、生成物、依存境界も合格した。`node docs/plan/v2-22/check.mjs` は旧資料を除くと参照先が欠けるため、全資料のある作業ツリーで確認した。棚卸しと凍結パック29ファイルの照合に合格した。
- `pnpm run package:check` は `--offline` の標準と `--ticket-postgres` 付きで成功。`node scripts/check-distribution.mjs` で13配布物を照合し、Web対象9単位も合格。前候補から変わったtarballは `@accesskit/contract` のみ。標準・PostgreSQLの実行時lockに新しい整合性値が反映された。依存とリポジトリのlockは不変。
- `pnpm run test:postgres` はPostgreSQL 17.12で両シードとも178件とGate 4件が合格。生成HTTP試験各2,000件はGateの内数。失敗・省略0。
- `pnpm run test:presidio` は起動・再起動5条件の一覧と詳細がすべて200。検出・非検出、異常応答、期限、停止、Projectのマスクと取消を確認した。`pnpm run test:ticket` は実Presidioでの詳細・一覧・更新、停止時取消、再起動、再送と配送が合格した。

今回は実装側のローカル検証。修正後の独立再レビュー、GitHub Actions、夜間全量、正式性能比較、実ホスト観測、公開判定は実施していない。性能追求の保留と旧候補のNO-GOを維持する。
