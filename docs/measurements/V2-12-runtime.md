# V2-12　実行環境の照合（2026-12-21 JST）

[ADR-066](../adr/ADR-066-public-api.md)採択記録 `556681d` を基点とする。[ADR-067案](../adr/ADR-067-runtime-support.md)と[検証表](../plan/v2-12/runtime-matrix.md)の裏付けとして現行構成を確認した。製品コード、依存、CIは変更していない。

## 1. 対象

macOS arm64、pnpm 12.23.0。両workspaceで `pnpm install --offline --frozen-lockfile --ignore-scripts` を実行した。DBとPresidioは固定digestのローカルイメージを使い、各ランナーの専用一時環境で実行した。接続先は合成データとloopbackに限定した。実行したNodeプロセスはmacOS、サービスコンテナはLinux arm64で、ActionsのLinux x64での検証は別に必要である。

| 対象 | バージョン・識別子 |
|---|---|
| ルート | Node 26.13.0、TS 6.0.3、製品13単位の `engines.node` は全て `>=26` |
| ルートlock SHA-256 | `30291262f32ed97d012c2c843c22a01fb862a250cf05cbacf4ed9bef621e224a` |
| v2 | Node 22.12.0、TS 5.9.3、5単位とも `>=22.12.0`。候補入力 `16eb5bf6429bba45c7cdd56e71fc093f181a7f210f2c08a63d4bd3ec6e896662` |
| v2 lock SHA-256 | `5c8d9b779c58109d21d112cfdeb68fd72d4d9418c4b9cd27cc0fdd2b4d6485ad` |
| PG | [ルート専用ランナー](../../packages/plan-kysely/test/run-postgres.mjs)の17.12と、[v2のCompose](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docker-compose.yml)の16.16。後者は `SHOW server_version` でも確認 |

導入後の直接依存のmanifestではKysely 0.29.9と `@secretlint/core` 14.1.0がNode 22以上、`@hono/node-server` 2.1.11が20以上、`pg` 8.23.1が16以上を指定している。これらは個別の下限である。CASLはルート7.1.3とv2の6.8.4、joseは6.2.19と6.3.0で違いがあり、移植時の依存再審査と意味論の照合が必要。検証表の分類は既存13単位、生成用1単位、条件付き1単位に対応する。

## 2. ローカル実行結果

| 設定 | コマンド | 結果 |
|---|---|---|
| ルート、`AK_SEED=20261203 AK_RUNS=2000` | `pnpm run test` | 型・生成物・境界検査と837件合格、省略0 |
| 同上、PG 17.12 | `pnpm run test:postgres` | 157件合格、省略0。[Ticketの実HTTP試験](../../packages/plan-kysely/test/ticket-http.pg.mjs)を含む。個別試験には独自の生成回数がある |
| ルート | `pnpm run package:check` | 13パッケージの実tarball、利用側の型と実行、25件のbundle検査に合格 |
| v2、`AK_SEED=20261220 AK_RUNS=500` | `pnpm run typecheck`、`pnpm run test:unit` | 境界・型検査と123件合格、集計上の省略1件。実DB・実検査器は下のliveで別に実施 |
| v2 | `pnpm run package:check` | 5パッケージの実tarballを使いNodeとworkerdで合格。v2の委任MCP例を含み、統合製品の動作証拠には数えない |
| v2 | `python3 -B -m unittest discover -s test/scripts -p 'test_*.py'`、`pnpm run test:startup:matrix` | readiness 5件合格。初回起動、両サービス再起動2回、Analyzer単独、Anonymizer単独の初回要求は5/5で200 |
| v2、上記seed・回数と `AK_GATE_RUNS=2000` | `pnpm exec tsx scripts/with-fixtures.ts test:live test:gate` | 実PG 16.16・実Presidioでlive 24件、Gate 7件合格、省略0。行集合317例、Gateの固定58例・生成2,000例（許可57、拒否1,899、DLP失敗44） |
| 凍結パック | `docs/plan/v0.1/` で `shasum -a 256 -c MANIFEST.sha256` | 29件一致 |

### 両workspaceの比較とTicket結合

v2を22.12.0、ルートを26.13.0でビルドし、以下をルートから26.13.0で実行した。比較専用の呼出しを配布物に含めない。

| 実行 | 確認した内容 |
|---|---|
| `bash comparison/v2-04/run.sh` | 19件中一致9・差分10。既存の[参照比較](V2-04-reference-comparison.md)の期待と一致。新旧の出力が同一という意味ではない |
| `bash integration/ticket/build.sh` | 契約生成・照合が正常終了 |
| `bash integration/ticket/live.sh` | 詳細はSQLiteと実Presidio。正常・内容拒否・制限行・障害と決定4件を確認 |
| `bash integration/ticket/live-list.sh` | PG 17.12と実Presidio。正常ページ、2件目の拒否、障害を確認 |
| `bash integration/ticket/live-write.sh` | PG 17.12と実Presidio。入力拒否、正常更新、障害時の取消、受領証のみの再送を確認 |

## 3. Web標準の追加確認

[再現手順と試験コード](V2-12-web-smoke.md)のとおり、ルートの9単位を別の空の利用側に導入し、同じ合成例をNode 26.13.0とworkerdで実行した。両方で認可32例の結果区分と、Facade経由の詳細200・404、開示項目・ETag・`no-store` の確認に合格した。esbuildの入力に利用側の外のファイルはなく、製品8単位がbundleに入った。`identity-jose` はpeerとして導入したが本人確認は合成で、実鍵取得を検証していない。

この追加確認は公開候補のGateに含めていない。統合後の全Web対象、実際のクラウド配備、Linux x64のActions、ルートのNode 22・24、他のDB版、今回の外部依存監査、性能・メモリの測定、独立レビューと実ホスト観測は未実施。現行の性能基準とWeek 6の判定は変更しない。
