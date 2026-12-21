# V2-18　Ticketの強制処理の検証（2026-12-21 JST）

基点はV2-17の `c47749a`。[4操作の役割と取引内の応答準備](../plan/v2-18/enforcement.md)を確認した。合成データ、ループバック、専用の一時DBを使用した。強制処理の実装は `7dfddfc`。続いて[ADR-070](../adr/ADR-070-private-route-registration.md)の採択によりFacadeをGatewayに移した。HTTPの形式と外部ライブラリの版は維持した。

## 重複実行と開示

変更前の新規PATCHは、更新後にホストが `enforceRead` で行を保護し、確定後に `enforceWrite` が同じ行を再度保護していた。外部の追加検査は既に同一版では再利用していた。今回、取引内に固定検査と封印を集約した。ロック後の変更権限の再確認、確定後の可視性と行版の確認、再送時の再読取は残した。

| 試験 | 観測結果 |
|---|---|
| [固定DLP](../../packages/enforcement/test/dlp.test.mjs) | 検査対象4文字列を各1回検査。確定前の戻り値は成功判定だけ。検査器の失敗と入出力の合計予算超過は取引内で拒否 |
| [応答準備](../../packages/enforcement/test/write.test.mjs) | 取消、確定不明、二重準備、行の差替え、版変更、最終確認での失効、確認関数なし、検査結果を待たない確定、成功判定のコピーで本文開示0件 |
| [SQLiteとPostgreSQLの同一シナリオ](../../integration/ticket/write-cases.mjs) | タイトルの追加検査は新規PATCH・詳細・再送で各1回、受領証の2形式・操作競合では0回。行版は1から2、受領証と成功outboxは各1件 |
| [一覧](../../packages/plan-kysely/test/ticket-http.pg.mjs) | 1件ずつの2ページで追加検査は計2回。先読みの重複検査なし。詳細と同じ項目のbytesと順序、cursor発行1件を確認 |
| [受領証](../../packages/gateway/test/facade-write.test.mjs) | パス・クエリの両形式で照会中に単調時計が期限を超えた場合は503。次の確認処理を呼ばず、受領証・ETagを返さない |

開発途中の試験では、準備結果を待たないホストが同じ行を返した場合に、非同期処理の完了順によって本文が返った。確定結果にその呼出し固有の成功判定を要求し、同一性を検査するよう修正した。ホストは引き続き、検査を待って失敗時に取り消す責任を負う。

## 実行結果

macOS arm64、Node 26.13.0、pnpm 12.23.0、PostgreSQL 17.12。`git archive` で `v2/` を除いたコピーに `pnpm install --offline --ignore-scripts --frozen-lockfile` を適用した。

| コマンド | 結果 |
|---|---|
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test` | 型・生成・依存境界と882件合格、省略0 |
| `pnpm run package:check` | 13 tarball、利用側の型・実行、25 bundle合格 |
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test:postgres` | 166件合格、省略0 |
| `pnpm run test:presidio` | 新規起動・両サービス再起動2回・各単独再起動の計5条件で一覧と詳細は全て200。検出・陰性各3件、不正応答・時間切れ・停止各2件、監査8件を照合 |
| `integration/ticket/` の `build.sh`、`live.sh`、`live-list.sh`、`live-write.sh` | 生成物、実Presidioの詳細・一覧・PATCHが合格。途中の一覧拒否、停止時の全取消、受領証だけの再送を含む |

作業ツリーで[Web標準部分の試験](V2-12-web-smoke.md)を新しい配布構成に合わせて実行した。packの一覧と入力の期待集合から単独の `facade` を外し、tarball数を8個に変更。読取のimportを `@accesskit/gateway/facade` に切り替え、Node・workerdとbundle入力の照合が合格した。統合前の強制処理の検証では既存の `pnpm run bench` と `pnpm run bench:dlp` は各3回とも予算内。凍結仕様29件のハッシュも一致した。

旧workspaceはNode 22.12.0で型・配布検査、単体123件合格（集計上の省略1件）。専用PG 16と実Presidioでlive 24件、gate 7件合格、省略0。旧経路の結果はルートに加算していない。性能追求の保留、Week 6の判定を維持した。

## ADR-070の配布境界

初回の確認では、開発用tarballから `@accesskit/gateway/route` の3関数をimportできた。POがADR-070を採択し、経路の登録と送信長の管理をGateway内部へ移した。上表は移設後に旧workspaceなしで再実行した結果。lockの変更はworkspace内の参照だけである。[更新後のSBOM](V2-18-sbom.cdx.json)は13単位と各manifestの直接依存を照合した。

- [配布検査](../../scripts/package-check.mjs)でパッケージの公開入口、実行時依存、NodeNextの型解決を照合した。旧 `@accesskit/facade` は未導入、`@accesskit/gateway/route` と内部の `dist/mark.js` は非公開。新しい入口と本体から登録・確認・送信長取得の関数を公開しない。
- [利用側試験](../../test/consumer/app.mjs)では合成Ticketの5経路、未登録・複製・ハンドラ差替えの拒否を確認した。Gatewayとidentity-joseだけを直接指定した別の利用側でも、core・enforcement・protector-jsonを導入せずに本体の実行と型検査に合格した。Facade利用時はこの3つのpeerも必要になる。
- Gateway本体のbundleはGatewayとHonoだけ（gzip 13,365 bytes）。FacadeはGateway内の合成と登録、core、enforcement、protector-json（gzip 17,450 bytes）。Honoを取り込まなかった。検査対象が26本から25本になったのは登録関数の単独入口を削除したため。
- 依存検査で非公開モジュールを直接参照できる製品コードを本体の `index.ts`、Facadeの `fixed.ts` と `response.ts` に限定した。ホストプロセス内の任意コードの隔離は保証しない。

今回の確認はローカルの合成環境に限る。GitHub Actions、独立レビュー、実ホスト接続、公開は未実施。
