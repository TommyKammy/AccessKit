# V2-14　契約生成の移植と独立照合（2026-12-21 JST）

[ADR-068の採択](../adr/ADR-068-deferred-mcp-delegation.md)を記録した `7a6b121` を基点に、[V2-14の生成工程](../plan/v2-14/contract.md)を実装した。ルートの生成・検証・配布物検査が `v2/` を除いた作業コピーで完結した。旧workspaceの削除、GitHub Actions、独立レビュー、公開、実ホストでの観測は今回の判定に含めない。

## 1. 期待値と差分

| 確認対象 | 根拠と結果 |
|---|---|
| 定義の不変条件 | [移植元の定義試験](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/packages/contract/test/contract.test.ts)から分類、構造上限、union、閉じた置換、公開メタ除去を選別。[ルートの試験](../../packages/contract/test/contract.test.mjs)で未分類・未対応・対応不備を拒否し、分類変更時の索引と公開・書込上限の連動を確認 |
| Ticket | [ADR-063の表](../plan/v2-05/ticket-contract.md)と[手書きの期待値](../../test/contracts/v2-14-ticket.test.mjs)で読取3項目、変更2項目、列、自由記述、状態、更新前提、cursor省略を照合。手書きのcatalogと一致 |
| 文字数 | 最初の試験で補助平面の文字200個をTypeBoxだけが拒否した。`maxLength` によるUTF-16単位の判定を、サロゲートペアを1文字として数える制約に置換。内部のTypeBoxと公開用のAjvで200文字の許可、201文字と制御文字の拒否が一致 |
| 構造化データ | [別資源の期待値](../../test/contracts/v2-14-structure.test.mjs)で項目IDとパス、必須・省略、空配列、末尾要素の欠落・未知キー、隠す枝と検査対象を照合。ネスト・配列の実行時認可と保護はV2-15・16に残る |
| 初回の対象外 | 旧整数版PATCH、終端null、JWT実装、チャネル別設定、代理・MCPを移植していない。生成用tarballの公開関数は `akField`、`defineResourceContract`、`stripAkMeta` の3個。本人HTTPの拒否試験は維持 |

一時コピーで生成済みJSONへ改行を追加すると生成物照合が失敗した。元に戻した後に `title` の `freeText` をfalseにして再生成すると独立した期待表が不一致を検出した。両方の復元後にバイト一致とTicketの4試験を再確認した。

## 2. ルートの検証

macOS arm64、Node 26.13.0、pnpm 12.23.0、TypeScript 6.0.3。実行対象のコードとlockfileをステージし、`git archive` で `v2/` を除外した一時コピーに展開。`v2/` がないことを確認して以下を実行した。

| コマンド | 結果 |
|---|---|
| `pnpm install --frozen-lockfile --offline --ignore-scripts` | ルートのlockfileで完了 |
| `pnpm run check:generated`、`pnpm run build:ticket`、`bash integration/ticket/build.sh` | 初回照合、再生成後のバイト比較、従来の入口の照合が成功 |
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test` | 型・生成・14パッケージの境界、851件合格、省略0。最初の作業ツリーで旧SBOMとの不一致を検出し、下記の新SBOMに切り替えて全件再検証 |
| `pnpm run package:check` | 14 tarballの型・実行・解決先を確認。26 bundleのうち生成用の1個だけにcontractとTypeBoxを含む。残り25個には両方とも含まない |

同じ実装の作業ツリーで `AK_SEED=20261203 AK_RUNS=2000 pnpm run test:postgres` は使い捨てPG 17.12で158件合格、省略0。`integration/ticket/` の `live.sh`、`live-list.sh`、`live-write.sh` は個別の一時環境で実Presidioを利用し、詳細の拒否、一覧途中の拒否と停止、更新取消と受領証再送を確認した。合成データのみ使用した。これらの結合試験では引き続き旧workspaceの検証用部品を使う。凍結パックの `MANIFEST.sha256` は29件一致。

## 3. 依存と再現性

`@sinclair/typebox` は[既存審査の台帳](V2-02-dependencies.csv)と同じ0.34.52を固定した。2026-07-11公開、同07-25に14日経過、MIT、保守者1名。台帳の審査時点で該当advisoryの記録なし。ルートのlockfileのSHA-512 integrityは台帳のarchiveと一致し、推移依存の追加は0。今回は既存審査を利用し、外部への新規照会は行っていない。

`pnpm run sbom:workspace -- docs/measurements/V2-14-sbom.cdx.json` で[58成分のSBOM](V2-14-sbom.cdx.json)を作成した。以前のG1-03e記録は保存し、[現行の照合試験](../../test/scripts/sbom.test.mjs)で全パッケージの依存名と版を検証する。ルートの開発用と定義用contractだけがTypeBoxを参照する。coreの外部実行依存は0。

- ルート `pnpm-lock.yaml` のSHA-256は `c0a56885e55ef7049e170bc0552808f83f41d439d7e48caebbeed61b621759b7`
- `ticket-detail.generated.json` のSHA-256は `902b3a6fe4af774c5eb9b3fd0b9f955c8344dd1b66d94da77250f2bd78386500`

## 4. 旧workspaceの維持

Node 22.12.0、pnpm 12.23.0で `v2/` を別に検証した。`pnpm run typecheck`、`AK_SEED=20261220 AK_RUNS=500 pnpm run test:unit`（123合格、省略1）、`pnpm run package:check`（Node利用側とworkerd）が成功した。`AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000 node --import tsx scripts/with-fixtures.ts test:live test:gate` で使い捨てPG 16と実Presidioを起動し、隔離を確認した。live 24件、gate 7件が合格し、どちらも省略0。固定58件と生成2,000件（許可57、拒否1,899、DLP失敗44）を含む。旧試験の件数を初回製品には加算しない。性能追求の保留とWeek 6の既存判定は維持する。
