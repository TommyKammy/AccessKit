# V2-20　Ticket参照ホストの移設と配布物での検証（2026-12-21 JST）

起点はV2-19の `5fc10a6`。検証した `examples/reference-host/src` のGit treeは `a5c86454646859e9c7b1e7d17c306ebc612948d5`。[ADR-064](../adr/ADR-064-first-release-policy.md)第2節、[ADR-065](../adr/ADR-065-unified-architecture.md)、[ADR-066](../adr/ADR-066-public-api.md)のTicket分を検証した。関連する不変条件はINV-01〜05・08〜12・14〜16、受入項目はA02・A04・D01〜04・G03〜06・I01〜07・L01〜02・Q03。

## 移したものと保ったもの

- [参照ホスト](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/examples/reference-host/README.md)の設定にポリシーとcatalogを移した。移設前のJSONと同一バイトで、ポリシーとcatalogのダイジェストは変わらない。設計文書は設定を参照する。[契約生成](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/examples/reference-host/build-ticket.mjs)と[起動](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/examples/reference-host/src/ticket-detail/store.mjs)は例の中だけで設定を解決する。起動時は生成された読取型と状態の候補も業務制約に照合する。
- [PostgreSQLホスト](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/examples/reference-host/src/ticket-detail/pg-host.mjs)、取引、決定監査、配送をHTTPの組立てと同じ例に移した。[初期化](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/examples/reference-host/db/ticket/schema.mjs)に合成DDL、cursor、成功outbox、ロールごとの権限設定をまとめた。DDLファイルの内容は不変。[実DB試験](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/packages/plan-kysely/test/ticket-schema.pg.mjs)で読取用・更新用の各段階で権限付与を失敗させ、途中の表を残さず、先に完了した段階を保持して再開できることを確認した。
- 生成器から独立した[期待表](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/test/contracts/v2-14-ticket.test.mjs)、[認可モデル](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/test/contracts/v2-15-authorization.test.mjs)、[SQLite・PG共通試験](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/integration/ticket/write-cases.mjs)を維持した。旧セッション経路、比較環境、実サービス試験の入口の統廃合はV2-22〜26に残す。

製品の公開API、HTTP契約、生成物、製品13単位の依存に変更なし。[参照例のmanifest](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/examples/reference-host/package.json)に実行用のplan-kysely・audit-kysely・Kysely、生成用のcontractとTypeBoxを明記した。ルートlockの差分は例のimporterだけ。検証用の利用環境ではHTTP接続に `@hono/node-server` 2.1.11、実DB試験に `pg` 8.23.1を使用した。いずれも既存の固定版。14日の待機と依存のインストールスクリプト禁止を維持した。

## 公開APIからの再現

[配布検査](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/scripts/package-check.mjs)でworkspace外の一時ディレクトリに実tarballを導入した。Ticket用に例のコード、設定、DDL、生成スクリプトをコピーし、保存済みの生成物を一度削除した。再生成結果が保存版とバイト一致することを確認後、生成スクリプトと定義ファイルを除去した。Ticketには設計文書や旧workspaceを渡していない。従来の別の認可試験は引き続き凍結fixtureを使う。

[利用側試験](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/test/consumer/ticket.mjs)で読み込むモジュールの解決先を確認した。実行時にcontractとTypeBoxを読み込まず、アプリ用と配送用を分けた接続で実HTTPの次の結果を確認した。

| 操作 | 結果 |
|---|---|
| 詳細・一覧 | 他人所有でも本人担当の1件だけを3項目で返した。本人所有かつ担当外、制限行、別テナントは各404 |
| PATCH | title権限なしは404、項目拒否を1件記録。status変更は200、確定版2 |
| 受領証 | パスとクエリで同じ受領証だけを返した。照会では追加検査を行わず、同一操作の再送でも受領証は1件 |
| 成功配送 | 受領証に対応するイベントを1件配送。次の取得は対象なし |

署名鍵と本人情報は合成し、JWTの検証に製品のidentity-joseを使った。利用側試験の追加検査器と監査受信先は試験用。実Presidioは下記の独立した連携試験で使った。

## 再現条件と結果

macOS arm64、Node 26.13.0、pnpm 12.23.0、PostgreSQL 17.12。ルートの試験は `v2/` を除いた作業コピーで `pnpm install --offline --ignore-scripts --frozen-lockfile` を実行。`AK_SEED=20261203 AK_RUNS=2000`。サービスは専用の使い捨て環境に限った。

| 検査 | 結果 |
|---|---|
| `pnpm run test` | 型、生成物、依存境界、883件合格、省略0 |
| `pnpm run test:postgres` | 177件合格、省略0。追加のDDL取消試験を含む |
| `pnpm run package:check` | 実tarball 13単位、利用側の生成・起動と型検査、25 bundle |
| `pnpm run package:check -- --ticket-postgres` | 同じ配布検査に4操作・5経路と監査配送を追加。[ルートCI](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/.github/workflows/ci.yml)にも設定 |
| `pnpm run test:presidio` | 初回は試験側に残った移設前のimportで起動前に停止。[参照先](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/integration/presidio/startup.mjs)の修正後、起動5条件すべて一覧と詳細200。陽性・陰性各3件、応答不正・期限・実停止各2件、監査8件が一致 |
| `integration/ticket/` の `build.sh`、`live.sh`、`live-list.sh`、`live-write.sh` | 生成物、詳細、一覧、更新、実停止による取消、再起動後の受領証再送・配送に合格 |

別の一時コピーでcatalogの更新可能項目を1件減らすと、生成処理は既存の生成物を上書きせず停止し、起動時の契約照合も失敗した。元のcatalogを戻すと生成物は再びバイト一致し、ポリシーを取り除くと起動できなかった。

作業ツリーで標準の `pnpm run bench` と `pnpm run bench:dlp` は各3回とも予算内。旧Week 6の判定と追加の性能追求の保留を維持した。

凍結仕様29件のハッシュが一致した。旧workspaceはNode 22.12.0、seed 20261220、通常500回、gate 2,000回の設定で型・配布検査、単体123件合格（省略1件）、専用PG 16と実Presidioでlive 24件・gate 7件合格（省略0）。[旧参照比較](https://github.com/TommyKammy/AccessKit/blob/89e6434e9c4608b328e200d51f65667cddbc59c4/comparison/v2-04/run.sh)は19件中9件一致、意図した差10件。差の解消や初回公開の合格には数えない。

実ホストへの接続、運用DBの移行、GitHub Actionsの実行、独立レビュー、公開は今回の検証対象外。第2資源での再利用と分類変更の伝播はV2-21で確認する。
