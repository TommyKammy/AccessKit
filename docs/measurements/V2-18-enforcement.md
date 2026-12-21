# V2-18　Ticketの強制処理の検証（2026-12-21 JST）

基点はV2-17の `c47749a`。[4操作の役割と取引内の応答準備](../plan/v2-18/enforcement.md)を確認した。合成データ、ループバック、専用の一時DBを使用した。依存、lock、配布単位とHTTPの応答形式に変更はない。

## 重複実行と開示

変更前の新規PATCHは、更新後にホストが `enforceRead` で行を保護し、確定後に `enforceWrite` が同じ行を再度保護していた。外部の追加検査は既に同一版では再利用していた。今回、取引内に固定検査と封印を集約した。ロック後の変更権限の再確認、確定後の可視性と行版の確認、再送時の再読取は残した。

| 試験 | 観測結果 |
|---|---|
| [固定DLP](../../packages/enforcement/test/dlp.test.mjs) | 検査対象4文字列を各1回検査。確定前の戻り値は成功判定だけ。検査器の失敗と入出力の合計予算超過は取引内で拒否 |
| [応答準備](../../packages/enforcement/test/write.test.mjs) | 取消、確定不明、二重準備、行の差替え、版変更、最終確認での失効、確認関数なし、検査結果を待たない確定、成功判定のコピーで本文開示0件 |
| [SQLiteとPostgreSQLの同一シナリオ](../../integration/ticket/write-cases.mjs) | タイトルの追加検査は新規PATCH・詳細・再送で各1回、受領証の2形式・操作競合では0回。行版は1から2、受領証と成功outboxは各1件 |
| [一覧](../../packages/plan-kysely/test/ticket-http.pg.mjs) | 1件ずつの2ページで追加検査は計2回。先読みの重複検査なし。詳細と同じ項目のbytesと順序、cursor発行1件を確認 |
| [受領証](../../packages/facade/test/write.test.mjs) | パス・クエリの両形式で照会中に単調時計が期限を超えた場合は503。次の確認処理を呼ばず、受領証・ETagを返さない |

開発途中の試験では、準備結果を待たないホストが同じ行を返した場合に、非同期処理の完了順によって本文が返った。確定結果にその呼出し固有の成功判定を要求し、同一性を検査するよう修正した。ホストは引き続き、検査を待って失敗時に取り消す責任を負う。

## 実行結果

macOS arm64、Node 26.13.0、pnpm 12.23.0、PostgreSQL 17.12。`git archive` で `v2/` を除いたコピーに `pnpm install --offline --ignore-scripts --frozen-lockfile` を適用した。

| コマンド | 結果 |
|---|---|
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test` | 型・生成・依存境界と881件合格、省略0 |
| `pnpm run package:check` | 14 tarball、利用側の型・実行、26 bundle合格 |
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test:postgres` | 166件合格、省略0 |
| `pnpm run test:presidio` | 新規起動・両サービス再起動2回・各単独再起動の計5条件で一覧と詳細は全て200。検出・陰性各3件、不正応答・時間切れ・停止各2件、監査8件を照合 |
| `integration/ticket/` の `build.sh`、`live.sh`、`live-list.sh`、`live-write.sh` | 生成物、実Presidioの詳細・一覧・PATCHが合格。途中の一覧拒否、停止時の全取消、受領証だけの再送を含む |

作業ツリーで[Web標準部分の試験](V2-12-web-smoke.md)を実行し、workerdで合格した。既存の `pnpm run bench` と `pnpm run bench:dlp` は各3回とも予算内。凍結仕様29件のハッシュも一致した。

旧workspaceはNode 22.12.0で型・配布検査、単体123件合格（集計上の省略1件）。専用PG 16と実Presidioでlive 24件、gate 7件合格、省略0。旧経路の結果はルートに加算していない。性能追求の保留、Week 6の判定を維持した。

## 公開条件の残件

Web試験のtarball利用側で `await import('@accesskit/gateway/route')` が成功し、`isMarked`、`markRoute`、`takeSealedLength` の3つを確認した。現行の配布検査は内部入口を含む開発用構成を確認している。[ADR-066 §3](../adr/ADR-066-public-api.md)の公開条件は未達。[ADR-070案](../adr/ADR-070-private-route-registration.md)の採否と実装後の再検証が必要である。GitHub Actions、独立レビュー、実ホスト接続、公開は未実施。
