# V2-10　統合アーキテクチャ案の照合（2026-12-21 JST）

[ADR-064](../adr/ADR-064-first-release-policy.md) の採択記録 `3d9fca2` を基点に、[ADR-065案](../adr/ADR-065-unified-architecture.md) と[移植対応表](../plan/v2-10/migration-map.md)を確認した。製品コードと依存はPR #105マージ時の `e35bfe8` と同じ。

## 設計の照合

- 両workspaceの `packages/*/package.json` を列挙し、対応表に既存13件とv2の5件がすべてあることを照合した。既存13件については `dependencies` と `peerDependencies` の名前の和集合を製品内・外部に分け、表と一致した。開発依存と外部ライブラリの推移依存はこの比較に含めていない。
- 表の製品内の直接依存を呼出側からたどり、未定義の依存先と循環がないことを確認した。条件付きの `dlp-presidio` を含め15単位・16本。定義器 `contract` への実行時の依存は置いていない。
- 表の試験ファイル名47か所を対応するパッケージの `test/` と照合した。保留する委任試験などの重複参照を含む。移植先での試験実行数には含めない。

## 現行構成の回帰確認

macOS arm64、pnpm 12.23.0。各workspaceで `pnpm install --frozen-lockfile --ignore-scripts --offline` を実行した。

| 対象 | コマンド | 結果 |
|---|---|---|
| ルート、Node 26.13.0 | `AK_SEED=20261203 AK_RUNS=2000 pnpm run test` | 型・生成物・境界検査と837件合格、省略0 |
| ルート | `pnpm run package:check` | 既存13パッケージの実tarball利用側試験合格 |
| v2、Node 22.12.0 | `pnpm run typecheck`、`AK_SEED=20261220 AK_RUNS=500 pnpm run test:unit` | 境界・型検査と123件合格、テスト集計上の省略1件 |
| v2 | `pnpm run package:check` | 5パッケージを梱包。Node、workerdの利用側試験合格 |
| 凍結パック | `docs/plan/v0.1/` で `shasum -a 256 -c MANIFEST.sha256` | 29件一致 |

今回の変更は文書のみ。統合後の配布物、実PostgreSQL、実Presidio、正式性能比較、実ホスト観測、独立レビューは今回の確認範囲外。旧候補のWeek 6判定を変更しない。
