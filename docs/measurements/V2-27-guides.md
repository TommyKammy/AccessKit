# V2-27　現行手順と履歴の分離（2026-12-22 JST）

[初回リリース計画](../plan/first-release.md)の V2-27。起点は V2-26 `a9c09165f9063d07accd9a0105864050f4452684`。[ADR-064 第2節](../adr/ADR-064-first-release-policy.md)、[ADR-065](../adr/ADR-065-unified-architecture.md)、[ADR-068](../adr/ADR-068-deferred-mcp-delegation.md)の整理条件を確認した。製品・参照ホストの実装、公開契約、依存、lock、CI、凍結パックは変更していない。

## 読み分けと出典

- [README](../../README.md) は未公開の状態とソースから試す入口、[開発・検証ガイド](../README.md) は現行のコマンド、[作業規約](../../AGENTS.md) は設計の優先関係と確認範囲を示す。CLAUDE.md は引き続きルートの AGENTS.md を参照する。
- [履歴索引](../history/README.md)に独立レビュー、失敗と是正、計測・復元の記録をまとめた。旧 Option D の ADR-001・002 は系統を明記し、削除直前の原文に出典注記を付けて参照先を変更した。当時の G3 未達と G5 未観測、NO-GO、追加最適化の保留を維持する。過去の測定原票は移設していない。
- [V2-03 記録](V2-03-workspace.md)に記載された当時のルート lock と CI のリンクを `e35bfe8` に固定した。両ファイルの SHA-256 は当時の表と一致。旧版と現行の検査コマンドを分けた。

## 履歴に依存しない動作確認

macOS arm64、Node 26.13.0、pnpm 12.23.0、PostgreSQL 17.12 UTF8。Git 履歴・導入済み依存・ビルド出力のない作業先を分け、審査済みキャッシュから `pnpm install --offline --frozen-lockfile --ignore-scripts` を実行した。開発ガイドの第1〜3節のコマンドを実行し、追加 seed でも単体と PG を検証した。初稿の `docker compose config --images` は専用ランナーの起動確認用変数が未設定で失敗した。手順を Compose の版と固定イメージの照合に修正し、起動確認は専用ランナーで行った。

| seed / AK_RUNS | test | test:postgres | 同コマンドの Gate | 生成 HTTP | 更新確定 |
|---|---:|---:|---:|---:|---:|
| 20261203 / 2,000 | 919 | 179 | 4 | 2,000 | 52 |
| 20261220 / 500 | 919 | 179 | 4 | 2,000 | 67 |

各系列で失敗・省略0。生成件数は Gate の内数で、同一検査の反復を独立の件数に加算していない。

- `build`、型・生成物・境界を確認し、`build:validators`、`build:ticket`、`build:project` の後も `check:generated` が合格。生成前後で追跡ファイルの内容に差なし。
- `test:presidio` の起動確認6件が合格。実サービスの冷起動、両方再起動2回、各単独再起動の初回は一覧・詳細ともに200。検出・非検出各3件、応答不正・期限・停止各2件と Project のマスク・取消が合格。`test:ticket` は詳細、一覧途中の拒否、更新取消、再開後の受領証のみの再送と配送を確認した。
- `package:check` は標準と PG 付きで各13 tarball、25 bundle、Web 9単位。PG 付きで Ticket・Project の実 HTTP と監査配送を確認。`check-distribution.mjs` で両構成の配布物と利用側 lock を照合。`sbom:workspace` の導入分は59コンポーネント。
- 製品コードが同じ起点の別展開先で `bench`、`bench:dlp` を順に実行。各3回、既定の1,000サンプル設定で予算内。正式な性能比較・再調整は行っていない。

## 履歴を使う照合と残件

- `node docs/history/check.mjs` で旧入力143件の SHA-256、公開文書12件の所在、旧 ADR 2件の本文とリンク移設、復元元から削除直前までの差が統合計画のみであることを確認。
- `node docs/plan/v2-22/check.mjs` で受入51件、INV 20件（保留の INV-20 を含む）、D 12件、脅威13件、保留7件、旧試験36ファイルを照合。
- `docs/plan/v0.1/` で `shasum -a 256 -c MANIFEST.sha256` を実行し、29件一致。凍結パックと G0 試作を除く Markdown の相対リンクと、同一リポジトリの固定コミットを指す blob・tree リンクはローカルのファイルと Git オブジェクトで確認した。
- 外部リンクの疎通、オンライン依存監査、夜間設定、GitHub Actions、実ホスト観測、公開受入は今回の対象外。次は REL-01〜03 で配布仕様と公開版の導入手順を確定する。
