# V2-09〜V2-25　独立再レビュー後の修正記録（2026-12-21 JST）

[初回修正](V2-09-25-review-fixes.md)の再レビュー対象は、`9ab6c75` に16ファイルの差分を反映したツリー `0d6ae28430996944fe39251c8e00c55e3e0a789a`。今回はそこからR-05、R-06、C-01を修正した。R-05とR-06は新しい回帰試験が変更前に失敗することを確認した。

## R-05　Unicodeパターンと文字数

[内部検証](../../packages/contract/src/schema.ts)では文字列型と長さを確認してから、元の正規表現をUnicodeモードで適用する。検査対象を文字列に暗黙変換しない。`pattern` 付きの内部検証ノードはTypeBoxの `Intersect` になる。DTOの `Static` と省略可否を維持し、[定義用API](../plan/v2-14/contract.md)の `index` と `publicSchemas` から項目型と公開制約を参照できる。検証用の正規表現ノードは公開Schema、`stripAkMeta` の出力、構造化読取の設定に持ち込まない。

[回帰試験](../../test/contracts/v2-14-structure.test.mjs)は `maxLength: 5` と `^..-[0-9]+$` で `📕-123` を拒否し、`📕A-12` と `AB-12` を許可した。読取・一覧・PATCHの各経路でTypeBoxの `Value.Check`、`TypeCompiler` とAjvが一致した。配列、nullable、後方参照、Unicodeプロパティ、非文字列も確認した。別途seed 20261220で合成文字列2,000件と6種類のパターンを組み合わせ、コードポイント数とUnicode正規表現を使った期待値に一致した。

## R-06　欠測と期限超過の併記

[計測判定](../../scripts/check-measurements.mjs)は対応する要求の添字を固定し、各検査の期限超過と系列全体の完全性を分けて判定する。[合成試験](../../test/gate/measurement.test.mjs)では、詳細とPATCHで `ms[0]=310`、`dlpMs[0]=301` のとき、`dlpMs[24]=null` でも同じ系列を `failed` と `missing` に残しNO-GOとした。一覧の10回分の検査区間はこの単一検査の期限判定から除外する。切り詰めた配列、途中の欠落、不正な値、HTTP区間との矛盾も確認した。別途、TicketとProjectの詳細・PATCHで超過と欠測の位置を変え、25件のうち別々の添字に超過1件とHTTPまたは検査の欠測1件を置く4,800通りでNO-GOと両方の記録を確認した。p95の算出条件、既存の性能基準と性能追求の保留を維持する。

## C-01　コールバックの移行

[公開APIの移行例](../plan/v2-11/public-api.md)に、別用途の任意第2引数を持つ関数を `fields => inspect(fields)` で包む例を追加した。[配布物の型試験](../../test/consumer/app.ts)で、既存の1引数形式とラッパーを受理し、任意の文字列引数を持つ関数の直接指定を拒否した。合成Contactの構造化読取でも、直接指定時の第2引数は `true`、ラッパー使用時は関数の既定値 `'en'` となった。

## 検証条件と結果

macOS arm64、Node 26.13.0、pnpm 12.23.0。`9ab6c7593464ea47eb863b085d05a7c498962d6a` からの累積コード・試験12ファイルを `git diff --binary -- examples packages scripts test` で取得したSHA-256は `ab6221d5b2b829a97b1feb2b2daf6a0bec0d056ffe098a57c6f164ce97afe569`。旧3経路を除いた4つのcheckoutで同じ差分を使用し、`pnpm install --offline --frozen-lockfile --ignore-scripts` を実行。合成データとloopbackを使用した。

- `pnpm run test` は `AK_SEED=20261203 AK_RUNS=2000` と `AK_SEED=20261220 AK_RUNS=500` の各911件が成功。失敗・省略0。型、生成物、依存境界、凍結パック29ファイル、`node docs/plan/v2-22/check.mjs` も合格した。
- `pnpm run package:check` は `--offline` の標準と `--ticket-postgres` 付きで成功。`node scripts/check-distribution.mjs` で13配布物とWeb対象9単位を照合。初回修正から変わったtarballは `@accesskit/contract` のみ。標準とPostgreSQLの実行時lockには新しいtarballの整合性値を反映した。ルートlock、審査済み利用側テンプレート、依存関係は不変。
- `pnpm run test:presidio` は起動・再起動5条件の一覧と詳細がすべて200。検出・非検出、異常応答、期限、停止、Projectのマスクと取消を確認した。`pnpm run test:ticket` は生成照合、実Presidioでの詳細・一覧・更新、停止時取消、再起動、再送と配送が合格した。
- `pnpm run test:postgres` はPostgreSQL 17.12で両シードとも178件とGate 4件が合格。生成HTTP試験各2,000件はGateの内数。失敗・省略0。

今回は実装側のローカル検証。修正後の独立レビュー、GitHub Actions、夜間全量、正式性能比較、実ホスト観測、公開判定は実施していない。旧候補のNO-GOを維持する。
