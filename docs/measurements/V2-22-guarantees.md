# V2-22　移植前後の保証の照合（2026-12-21 JST）

[照合表](../plan/v2-22/guarantees.md)の実行記録。対象はV2-21の `78298f40632ee59c9f49e6f47fab7b96985e6b1f`。この記録と検査の追加による製品・試験・lockの変更はない。macOS arm64、pnpm 12.23.0。合成データ、loopback、専用の一時DBとローカルPresidioのみを使用。開始時に `DATABASE_URL` と `RUN_LIVE_PRESIDIO` を解除し、各workspaceで `pnpm install --offline --ignore-scripts --frozen-lockfile` を実行した。

## 統合先

Node 26.13.0、PG 17、ルートlockのSHA-256は `3d0f4eed53eaa773e7e5ede65fe12040558a4f32ffdc401660e92e557f6495f3`。U・KとP・L・Wはそれぞれ `git archive HEAD -- . ':(exclude)v2'` から作った別の空ディレクトリで実施した。設定は `AK_SEED=20261203 AK_RUNS=2000`。個々の試験の回数は[既存の倍率](../../test/support/runs.mjs)に従う。その他は同じ候補の作業ツリーで実行した。

| 証拠 | コマンド | 結果 |
|---|---|---|
| U | `pnpm run test` | 型・生成物・境界、887件合格、省略0。構造化読取の許可63通り、Projectの変更前後の独立モデル2,000件を含む |
| P | `pnpm run test:postgres` | 178件合格、省略0。Ticketの実体と独立行モデル・SQLの一致、一覧の全ページ、失効、取消、再送・復旧、Projectの分類変更を確認 |
| K | `pnpm run package:check -- --ticket-postgres` | 13 tarball、25 bundle、型、Gateway単独、TicketとProjectの生成・実HTTP・監査配送が合格 |
| L | `pnpm run test:presidio` | 冷起動、両方再起動2回、Analyzer単独、Anonymizer単独の各回で一覧・詳細200。陽性・陰性各3、応答不正・期限・停止各2、監査8件。Projectのマスク・検出拒否・停止時取消も合格 |
| W | `bash integration/ticket/build.sh` と同じ場所の `live.sh`、`live-list.sh`、`live-write.sh` | 生成物一致、詳細、一覧の途中拒否、更新時の停止・取消、再起動後の受領証のみの再送と配送が合格 |
| C | 旧版の型検査とルートの `pnpm run build` 後に `bash comparison/v2-04/run.sh` | 旧参照同士の19件は一致9、差10。既知の差の内訳は詳細4、一覧2、通常更新2、別所有者1、取消1。欠測等の障害注入は別集計 |
| B | `pnpm run bench`、`pnpm run bench:dlp` | 標準予算は各3回、失敗0。D03の正式比較・G3判定には使わない |
| F | `pnpm run eval:dlp` | 123件（固定63、変形24、陰性36）。固定基準の失敗0。評価出力のresidual 23件、falsePositives 9件を残す |
| S | `pnpm run sbom:workspace -- <出力ファイル>` | CycloneDXのcomponents 57件。供給網再審査はV2-24、公開物の再作成はREL-06 |
| H | 参照のみ | [G0の採否](G0-05-gate-report.md)、[I0の縦切り](I0-01-reference-host.md)、[実Retraced](I1-09-retraced-real.md)、[旧判定](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/adr/ADR-002-pause-performance-tuning.md)を保存。今回の実行件数には含めない |
| X | 初回対象外 | INV-20とO01〜04、X01の製品化、M1〜7の代理・MCP部分は[対象外の扱い](../plan/v2-22/guarantees.md)に従う |

## 移植元

旧 `v2/` でNode 22.12.0、PG 16、`AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000`。候補識別は[保存した固定版](../plan/v2-13/deferred-mcp.md)と同じ。`e35bfe8` から `v2/` と専用workflowを一時展開し、Git tree・blob、両候補の `identifyCandidate()` と保存用consumer lockを照合した。差分は `v2/docs/plan/upstream-integration.md` のみ。実行したのは統合前の実装が残る `78298f4` 側の旧workspaceで、展開した固定版を二重に集計していない。

| 実行 | 結果 |
|---|---|
| `pnpm run typecheck`、`pnpm run test:unit` | 型・境界が合格、123件合格。単体の集計で省略1件（実PGの行集合比較）。実PG outbox・実Presidioのsuiteもオフラインでは起動せず、下記liveで実行 |
| `pnpm run package:check` | 旧5単位の利用側、型、Node、workerdのmainが合格。保存用lockとヘッダーを外した利用側lockは別物。後者のSHA-256は `b7d533933e1235070aab4d2326a4fde496ffef84a2b94e33e8d2e5b74e993635` |
| `python3 -B -m unittest discover -s test/scripts -p 'test_*.py'` | 起動可否の判定5件合格 |
| `pnpm run test:startup:matrix` | 専用環境の冷起動・両方再起動2回・各単独再起動で5回とも200、完了記録あり |
| `pnpm exec tsx scripts/with-fixtures.ts test:live test:gate` のlive | 24件合格、省略0。実PG行集合は固定17・本人150・代理150。実outbox、実Presidio、起動、期限、障害、復旧、合成Shadowを含む |
| 同じ環境のgate | 7件合格、省略0。固定58、生成2,000（許可57、拒否1,899、DLP失敗44）。実列の取得は登録前後とも77、開示は0→22、監査は各14件 |

[旧起動確認試験](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/test/scripts/test_presidio_readiness.py)はメール・電話の範囲、置換の完全性、停止を検査する。[統合先](../../integration/presidio/readiness.py)はさらにPERSONだけを指定して1人分の範囲を要求する。一時コピーで旧試験の正常応答にこの3回目の呼出しと範囲8〜21の応答を追加し、要求内容も照合した。未検出、別種、開始・終了のずれ、閾値未満、重複、欠落、timeoutを拒否する1試験を追加して6件合格。応答を差し替えた補助試験で、実サービスの件数には含めない。V2-23で常設する。

旧Gateには代理が含まれる。統合側のProjectの生成は実体判定と項目権限の試験である。いずれもV2-23の本人HTTP生成数に加算しない。旧workerdの成功を統合側の互換性確認に使わない。

## 撤回と残件

1. U・Kの一時コピーから `integration/ticket/` と `comparison/v2-04/` を一時退避し、`node --test examples/reference-host/test/ticket-write.test.mjs` を実行した。`write-cases.mjs` がなく `ERR_MODULE_NOT_FOUND` で停止した。[SQLite側](../../examples/reference-host/test/ticket-write.test.mjs)と[PG側](../../packages/plan-kysely/test/ticket-write.pg.mjs)の直接参照を確認した。退避中に実行したのはSQLite側のみ。
2. 両ディレクトリを戻すと同じ試験が44件合格、省略0。`diff -qr` で両方とも元の内容と一致した。44件はUに重複加算しない。V2-23で移設してから再試験する。V2-26の全削除・撤回試験は残る。
3. 凍結版 `MANIFEST.sha256` の29件が一致。`node docs/plan/v2-22/check.mjs` で受入51件とINV全20件の参照、D01〜12、T-01〜13、M1〜7、旧試験36ファイル（TypeScript 35、Python 1）、実装と試験のリンクを照合した。別コピーで受入IDの欠落・重複、INVの誤対応、脅威ID欠落、旧試験の重複、証拠欄の欠落、リンク切れの7通りを個別に与え、すべて検査が失敗することを確認した。

今回の成果は対応関係の確認。正式なD03比較、統合版のworkerd、実受信先、実ホスト観測・Dual・切替、GitHub Actions、独立レビュー、公開は未実施。旧Week 6は詳細のp95増分 +5.702667 msが上限 +5 msを超え、G5の観測も未実施。NO-GOと追加最適化の保留を維持する。
