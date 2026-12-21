# V2-13　本人HTTPの隔離と保留試験の復元（2026-12-21 JST）

[ADR-067](../adr/ADR-067-runtime-support.md)採択記録 `985c18a` を基点に、[ADR-068案](../adr/ADR-068-deferred-mcp-delegation.md)の保存方法と、採択済みの初回範囲を確認した。変更は文書・試験・配布検査に限り、製品の実装、manifest、依存、CI、`strict/1` は変更していない。

## 1. 初回製品の範囲

[実PGのTicket試験](../../packages/plan-kysely/test/ticket-write.pg.mjs)を追加した。同じ所属の合成人物について、本人HTTPの資格でPATCHを確定し、実在する行・受領証を使って詳細、一覧、パスとクエリの受領証照会が200になることを確認した。次に、同じ発行者・主体の署名済み資格を使って以下を照合した。

| 資格 | 対象 | 結果 |
|---|---|---|
| HTTPを許すが `act` を含む | 詳細・一覧・PATCH・受領証2形式 | 5件とも401 `unauthenticated` |
| `ak_ch` がMCPのみ | 同上 | 5件とも401 `unauthenticated` |

拒否10件は `no-store`、ETagなし、本文は `code` と `correlationId` のみ。各5件の前後で業務行のtitle・版、UPDATE回数、cursor・決定監査・受領証・成功outboxの件数、合成検査器の呼出回数に変化なし。拒否されたものと同じPATCHを本人資格で実行すると200で版が3に進んだ。これはPG試験1件の中の確認である。検査器を実サービスに接続したのは第2節の復元試験である。

[配布検査](../../scripts/package-check.mjs)では空の利用側に導入されたパッケージのmanifest名をたどり、推移依存を含む `@accesskit/adapter-mcp` と `@modelcontextprotocol/` 配下の混入を検査した。[利用側](../../test/consumer/app.mjs)からadapterを解決できず、`strict/1` の主体種別が `human` と `service` であることも確認した。これは現行ルートの配布検査であり、統合後の公開型・依存・サンプルの再確認は残る。

## 2. 固定履歴だけからの復元

[保存表](../plan/v2-13/deferred-mcp.md)の基点はマージ済みの `e35bfe8`。`v2/` の154ファイルと専用workflowをGitから取り出した。保存表第2節で個別に挙げた40ファイルは全てこの履歴にある。V2-13作業時点までの対象差分は `v2/docs/plan/upstream-integration.md` のみ。移植元の実行入力とlockの識別子は一致した。

最初の展開先ではDockerから初期化SQLがディレクトリとして見え、PGが起動できずlive・Gateの開始前に停止した。該当環境を終了し、同じファイルを読み取り専用でマウントして差を確認した。共有可能な別の空ディレクトリでSQLとreadinessスクリプトの事前確認を行い、同じアーカイブから全手順を完了した。さらに文書のBash手順から別の一時環境を作り、識別子の照合と全試験の成功を再現した。以下の件数に再実行分は加算していない。

| 復元先の確認 | 結果 |
|---|---|
| 候補入力、製品lock、利用側lock、型・境界 | 保存表の値と一致。5パッケージの境界検査合格 |
| `pnpm run test:unit` | 123件合格、集計上の省略1件。実MCP SDKによるJSON-RPC、委任必須、権限の積、空権限・多段委任拒否、チャネル、監査を含む |
| `pnpm run package:check` | 旧5パッケージのtarballを導入。代理MCPの利用側試験がNodeとworkerdで合格 |
| `pnpm exec tsx scripts/with-fixtures.ts test:live test:gate` | 実PG 16.16・実Presidioでlive 24件、Gate 7件合格、省略0。PGの行集合317例（固定17、本人150、代理150）。Gate固定58例と生成2,000例（許可57、拒否1,899、DLP失敗44） |

## 3. 現行workspaceの回帰確認

macOS arm64、pnpm 12.23.0。両workspaceと復元先で `pnpm install --offline --frozen-lockfile --ignore-scripts` を実行。ルートはNode 26.13.0、`AK_SEED=20261203 AK_RUNS=2000`。v2と復元先はNode 22.12.0、`AK_SEED=20261220 AK_RUNS=500`、生成Gateは `AK_GATE_RUNS=2000`。DB・検査器はローカルの使い捨て環境を使用した。

| 対象 | コマンド | 結果 |
|---|---|---|
| ルート | `pnpm run test` | 型・生成物・境界と837件合格、省略0 |
| ルート | `pnpm run test:postgres` | PG 17.12で新規1件を含む158件合格、省略0 |
| ルート | `pnpm run package:check` | 13パッケージの実tarball、利用側実行・型と25件のbundle検査に合格 |
| v2 | `pnpm run typecheck`、`pnpm run test:unit`、`pnpm run package:check` | 型・境界、123件合格、集計上の省略1件。Nodeとworkerdで合格。live・Gateは第2節の独立した復元先で実施 |
| 凍結パック | `docs/plan/v0.1/` で `shasum -a 256 -c MANIFEST.sha256` | 29件一致 |

V2-26の削除と削除後のクリーンビルド、GitHub Actions、性能測定、独立レビュー、実ホスト観測は未実施。復元した代理試験の結果は初回版の合格件数、ADR-036の採択、Week 6の進級、公開承認に使わない。
