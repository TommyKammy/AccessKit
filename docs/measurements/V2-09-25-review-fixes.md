# V2-09〜V2-25　独立レビューの修正記録（2026-12-21 JST）

対象は `e35bfe8..9ab6c75` の独立レビューで指摘されたP2の4件。修正前に再現条件を試験へ追加し、4件とも失敗を確認した。以下は実装側での再検証で、修正候補の独立再レビューとPO受入は別に行う。

## 変更と回帰試験

| 指摘 | 修正と確認結果 |
|---|---|
| R-01　生成契約 | [契約生成](../../packages/contract/src/resource.ts)でTypeBoxの文字数をコードポイント単位に統一し、整数の未指定境界に安全整数の上下限を補った。[内部・公開・構造化の照合](../../test/contracts/v2-16-structure.test.mjs)で `📕a` は2文字として許可、±2の53乗は拒否。読取・一覧・PATCH、nullable、片側だけの上限と下限、[配列内の既存パターン](../../test/contracts/v2-14-structure.test.mjs)を確認 |
| R-02　構造化読取 | [保護処理](../../packages/protector-json/src/protect.ts)が投影後の自由記述の有無を[検査処理](../../packages/enforcement/src/dlp.ts)へ伝える。詳細・一覧ともに、自由記述のない場合は任意検査の成功を受理し、任意検査器のエラー応答は `skipped` に記録。自由記述の必須検査と、設定された必須検査器すべての成功確認を維持。[混在時の証跡](../../test/contracts/v2-16-structure.test.mjs)も確認 |
| R-03　計測判定 | [判定器](../../scripts/check-measurements.mjs)で同一要求の検査区間をHTTP区間と照合。[合成試験](../../test/gate/measurement.test.mjs)でHTTP 300 ms、検査301 msのみならINCOMPLETE。HTTP 310 ms、検査301 msの単一検査はNO-GO。一覧は10回にわたる区間を単一検査の期限と比較しない。矛盾と既知のHTTP超過が混在すればNO-GO |
| R-04　Project決定監査 | [参照ホスト](../../examples/reference-host/src/project/host.mjs)が空一覧の `allow` を保持し、適用したマスクと除去は空配列にした。[実HTTPとDBの照合](../../examples/reference-host/test/project-cases.mjs)で分類変更前後それぞれに、担当行のないagentの空一覧と監査を追加。従来の非空一覧・詳細の期待値も確認 |

[公開APIの補足](../plan/v2-11/public-api.md)に構造化読取の検査コールバックの第2引数を記載した。既存の1引数形式は継続できる。パッケージの追加、依存関係・ルートlockの変更、旧経路の削除はない。

## ローカル検証

macOS arm64、Node 26.13.0、pnpm 12.23.0。起点 `9ab6c7593464ea47eb863b085d05a7c498962d6a` から旧3経路を除外した4つのcheckoutに、同じコード・試験差分を適用した。`pnpm install --offline --frozen-lockfile --ignore-scripts` を使用。合成データ、loopback、一時PG 17.12と実Presidioに限定した。

- `git diff --binary -- examples packages scripts test` によるコード・試験10ファイルの差分SHA-256は `3f775aba1f2e283c56eedb057f430fd4d62dd764a775e1be5c4c449480fe427d`。文書は含めない。凍結パック29ファイルと `node docs/plan/v2-22/check.mjs` も照合した。
- `pnpm run test` は `AK_SEED=20261203 AK_RUNS=2000` と `AK_SEED=20261220 AK_RUNS=500` の各907件が合格、失敗・省略0。型検査、生成物、依存境界も合格。別途、seed 20261220の合成文字列2,000件を4種類の長さ制約に当て、PATCHのTypeBox・Ajvとコードポイント数の比較が一致した。
- `pnpm run package:check` は `--offline` の標準と `--ticket-postgres` 付きの両方が成功。`node scripts/check-distribution.mjs` で13単位のtarballとWeb対象9単位を照合した。変更された配布物はcontract、protector-json、enforcement。3単位の新しい整合性値を結び付けたため、標準とPostgreSQLの利用側lockの実行時ハッシュは変わる。審査済みテンプレートとGateway単独構成は不変。
- `pnpm run test:presidio` は起動直後・再起動5条件で一覧と詳細が200。検出・非検出、応答不正、期限、停止、Projectのマスクと更新取消も合格した。
- `pnpm run test:ticket` は生成照合、詳細・一覧・更新の実Presidio連携、停止時の取消、再起動、再送と配送が合格した。
- `pnpm run test:postgres` は通常・追加の各シードで178件とGate 4件が合格、失敗・省略0。生成HTTP試験はGateの内数で各2,000件。空一覧の決定監査を含むProjectの試験は配布物でも成功した。

## 判定の範囲

正式性能比較と追加最適化は実施せず、旧候補のNO-GOを維持する。GitHub Actionsでの同一候補の検証、夜間全量、実ホスト観測、公開判断は含めていない。旧構成を削除する前に、[V2-25の引渡し条件](../plan/v2-25/ci.md)を確認する。
