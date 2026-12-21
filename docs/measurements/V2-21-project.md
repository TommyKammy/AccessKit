# V2-21　Projectの組込みと分類変更の検証（2026-12-21 JST）

起点はV2-20の `89e6434`。検証した `examples/reference-host/src` のGit treeは `275968044ba5ddb44d01ab76043ef6ba23f393f1`。対象は[第2資源の組込み](../plan/v2-21/project.md)、INV-01〜05・08〜16、A02・A04・D01〜04・E02・G03〜06・I01〜07・I10・L01〜02・Q03の関連部分。製品の `packages/*/src`、製品manifest、公開API、依存とlockfileの変更はない。

## 確かめたこと

[独立した期待表](https://github.com/TommyKammy/AccessKit/blob/78298f40632ee59c9f49e6f47fab7b96985e6b1f/test/contracts/v2-21-project.test.mjs)で、請求コードを `INTERNAL` とした変更前と `RESTRICTED` とした変更後を比較した。生成器が期待値を書き換えることはない。追加の2,000ケースでは、役割、所属、本人担当、アーカイブ、別テナント、権限版、更新項目の組合せを両版の実体判定・項目検査と照合した。HTTPの件数や旧Gateの合格件数には加算しない。

[共通の実HTTP試験](https://github.com/TommyKammy/AccessKit/blob/78298f40632ee59c9f49e6f47fab7b96985e6b1f/examples/reference-host/test/project-cases.mjs)を[workspaceの一時DB](https://github.com/TommyKammy/AccessKit/blob/78298f40632ee59c9f49e6f47fab7b96985e6b1f/packages/plan-kysely/test/project.pg.mjs)と[配布物の利用側](https://github.com/TommyKammy/AccessKit/blob/78298f40632ee59c9f49e6f47fab7b96985e6b1f/test/consumer/ticket.mjs)で実行した。各試験内では同じDBを使い、旧版での更新後に、詳細の追加検査中に有効な版を切り替えた。行・受領証・成功監査・旧cursorを残して確認した。

| 試験 | 観測した結果 |
|---|---|
| 変更前 | 本人担当の行を詳細と一覧に表示。連絡先を部分マスクし、請求コードを開示。形式不正は400。有効な請求コードの更新は200、行版2、受領証と成功イベント各1件 |
| 変更中 | 処理中の旧詳細は404、旧一覧は403、旧版の更新は404。新ホストは旧cursorを400で拒否 |
| 変更後 | 本人担当のagentと同じテナントのmanagerに対して、詳細・一覧から請求コードを除外。アーカイブ済みの行と他テナントを拒否。agentの2ページは計2件、managerは3件。別人へのcursor転用も拒否 |
| 更新拒否 | 名称と機密化した請求コードの混在は両者とも400。部分更新なし。項目拒否の記録2件を確認。拒否監査の保存失敗は503 |
| 照会・再送 | 変更前と同じ受領証を返し、本文は変更後の項目に限定。別人の照会は404、同一操作IDの内容違いと行版競合は409。所属取消後は処理中の本文、受領証、継続を拒否 |
| 成功監査 | 追加検査停止と成功outboxの障害でそれぞれ更新を取り消した。復旧後の名称更新で行版3、受領証と成功イベントは各2件。請求コードの保存値は変更前の確定値のまま。配送した2件のポリシー参照と変更項目は各版に一致し、3回目の取得は対象なし |
| 値の保護 | 詳細・一覧の許可記録でマスク対象は両版ともcontact_email。除外対象は変更後のみbilling_code。拒否監査では既知の対象項目名だけを記録。監査記録と配送イベントに名称、メール原文、請求コードの合成値がないことを照合 |

[配布検査](https://github.com/TommyKammy/AccessKit/blob/78298f40632ee59c9f49e6f47fab7b96985e6b1f/scripts/package-check.mjs)は実tarballから両資源を生成し、保存版とのバイト一致を確認した。定義と生成スクリプトを一時環境から除去し、実行中にcontract・TypeBoxが読み込まれないことも検査した。旧版のProject設定は比較用の一時データ。TicketとProjectは同じクラスタの別DBで動かした。

## 条件と結果

macOS arm64、Node 26.13.0、pnpm 12.23.0、PostgreSQL 17.12。旧 `v2/` を除いたコピーで `pnpm install --offline --ignore-scripts --frozen-lockfile` を実行。`AK_SEED=20261203 AK_RUNS=2000`。合成データと専用の一時サービスを使用した。

| コマンド | 結果 |
|---|---|
| `pnpm run test` | 生成物、依存境界、型、887件合格、省略0。Projectの追加4件を含む |
| `pnpm run test:postgres` | 178件合格、省略0。Projectの追加1件を含む |
| `pnpm run package:check` と `pnpm run package:check -- --ticket-postgres` | 13 tarball、型、25 bundleに合格。後者で両資源の実HTTPと監査配送を実行 |
| `pnpm run test:presidio` | Ticketの起動5条件で一覧・詳細が全て200。陽性・陰性各3件、応答不正・期限・停止各2件、監査8件が一致。[Project](https://github.com/TommyKammy/AccessKit/blob/78298f40632ee59c9f49e6f47fab7b96985e6b1f/integration/presidio/project.mjs)は一覧のマスク、人名検出時の404、Analyzer停止時の503を確認。行版1、受領証と成功outboxは各0件 |
| `integration/ticket/` の `build.sh`、`live.sh`、`live-list.sh`、`live-write.sh` | 生成物照合、詳細、一覧、更新、停止、再起動と配送に合格 |

作業ツリーで標準の `pnpm run bench` と `pnpm run bench:dlp` は各3回とも予算内。追加の性能追求の保留と旧Week 6の判定は維持した。

旧workspaceはNode 22.12.0、seed 20261220、通常500回、gate 2,000回の設定で型・配布検査、単体123件合格（省略1件）、専用PG 16と実Presidioのlive 24件・gate 7件合格（省略0）。[旧参照比較](https://github.com/TommyKammy/AccessKit/blob/78298f40632ee59c9f49e6f47fab7b96985e6b1f/comparison/v2-04/run.sh)の19件は一致9件、既知の差10件。凍結仕様29件のハッシュが一致した。

旧D10の管理者による機密項目の原文参照・更新は[ADR-069](../adr/ADR-069-structured-read-protection.md)に合わせ、両方とも許可しない。旧例と同等の権限を再現したとは扱わない。実ホスト、外部の監査受信先、MCP、代理、GitHub Actions、独立レビュー、公開は検証対象外。V2-22で保証の対応を照合する。
