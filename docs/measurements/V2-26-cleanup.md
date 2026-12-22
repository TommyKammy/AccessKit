# V2-26　旧構成の撤去と撤回試験（2026-12-22 JST）

[ADR-064 §2](../adr/ADR-064-first-release-policy.md)、[ADR-067](../adr/ADR-067-runtime-support.md)、[ADR-068](../adr/ADR-068-deferred-mcp-delegation.md)に基づく。[PR #106](https://github.com/TommyKammy/AccessKit/pull/106) のマージ後に製品workspaceとCIを一つにした。公開API、認可・保護・監査の契約、製品の実装と依存は変更していない。

## 削除前の証拠

[マージコミット](https://github.com/TommyKammy/AccessKit/commit/e997cd51ee06c00a06bf88283c9eb51cd5f42267)とPRの先頭 `1735a41` は同じGit tree `1d6b0e26cf1238fd235167265652e715e79d5ef0`。V2-25時点で未確認だったGitHub Actionsの実行を照合した。

| GitHub Actions | 統合CI | 旧v2 | Ticket参照比較 |
|---|---|---|---|
| PR | [7成功](https://github.com/TommyKammy/AccessKit/actions/runs/50809930710) | [4成功](https://github.com/TommyKammy/AccessKit/actions/runs/50809930697) | [1成功](https://github.com/TommyKammy/AccessKit/actions/runs/50809930661) |
| mainへのpush | [7成功](https://github.com/TommyKammy/AccessKit/actions/runs/50902960524) | [4成功](https://github.com/TommyKammy/AccessKit/actions/runs/50902960393) | [1成功](https://github.com/TommyKammy/AccessKit/actions/runs/50902960514) |

[夜間設定の手動実行](https://github.com/TommyKammy/AccessKit/actions/runs/50810169924)も同じPR先頭で7ジョブ成功。本人HTTP生成は通常2,000件、夜間20,000件、追加seed各2,000件。定期トリガーの発火自体は未確認。旧比較19件の一致9件と[説明済みの差10件](../plan/v2-22/guarantees.md)を維持した。上表の結果は削除前に限る。

## 固定履歴と再現

- [V2-13の手順](../plan/v2-13/deferred-mcp.md)で `e35bfe8eca8f51d578731d7ff16960611267d0d8` を独立した場所に展開した。tree、専用workflowのblob、source、製品lock、利用側lockを保存表と照合。Node 22.12.0、pnpm 12.23.0、seed 20261220、500回、Gate 2,000回。型・境界、単体123件、実tarball・workerd、専用PG 16と実Presidioのlive 24件・Gate 7件が合格。単体集計の省略1件は実PGで別実行した。
- 削除直前までの差は `v2/docs/plan/upstream-integration.md` の進捗だけ。M1〜M7の実装・検査・lockに差はない。最終保存先は [旧workspace](https://github.com/TommyKammy/AccessKit/tree/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2)（tree `3cbbd037e611326ca410b60f8fb33b5bcb6ec01d`）。比較用コードと専用CIを含む再現には同じコミット全体を別にcheckoutする。撤去対象を `git archive` で取り出し、削除前の内容と一致することを確認した。
- 削除後もフル履歴から `bash docs/plan/v2-23/replay.sh` で基準CASL・測定器・旧判定器を復元し、識別子・型・境界と33件の試験が合格。通常のビルドとCIは履歴の展開を必要としない。
- [照合スクリプト](../plan/v2-22/check.mjs)を固定コミット参照に変更。削除前後で受入51件、INV 20件（保留のINV-20を含む）、D 12件、脅威13件、保留7件、旧試験36ファイルが一致。[凍結パック](../plan/v0.1/README.md)のMANIFEST全29件が一致した。

### 本人HTTPへの引継ぎ

[保証照合表](../plan/v2-22/guarantees.md)の試験IDを使う。この表は撤去時に実行した本人分だけを示す。旧試験の直接の対応や再開時の点検範囲との差は[再開条件の対照表](../plan/v2-22/guarantees.md#対象外の再開条件)に記載した。代理とMCPの再開条件は[保存表](../plan/v2-13/deferred-mcp.md)とADR-036に残る。

| 保存ID | 移植先 | 合格した検査 | 保留 |
|---|---|---|---|
| M1 | V02・04 | 本人資格、5経路の代理・チャネル拒否 | actorの解析・委任 |
| M2 | V03・04 | 本人の項目制限、テナント、実PGの行集合同値性 | 二主体の権限の積 |
| M3 | V02・04・08 | メタ除去、入力制限、保護済み応答 | SDK、実JSON-RPC |
| M4 | V05〜09 | 構造化投影、必須検査、取引・監査の分離 | actor固有の監査・制限 |
| M5 | V12・13 | 生成HTTP、実列・分類の変更 | 代理分の期待表 |
| M6 | V10・11・14〜16 | 失効、復旧、Project、観測集計と配送 | MCPの一覧・詳細と実ホスト観測 |
| M7 | V01、V2-25配布 | 利用側3構成、Node、Web、workerd | 旧SDKと旧5単位の配布 |

## 操作の撤回

[ADR-063](../adr/ADR-063-integrated-ticket-contract.md)に従い、旧契約への転送を行わない。削除前後の試験では更新成功の配送を確認した。以下は[独立レビューのR-01](../review/V2-26-27-efadccf.md)を反映した[実PG回帰試験](../../packages/plan-kysely/test/ticket-write.pg.mjs#L359)の手順。合成環境の1ホスト・1テナントを対象とする。

1. 詳細と一覧を取得し、次ページが読めることを確認する。更新取引で受領証を挿入した後、COMMIT前に受付を止める。進行中の応答と取引の終了を待つ。
2. 詳細、一覧、PATCH、パスとクエリの両方の受領証照会で新規接続を拒否。業務版2、受領証1件、対応する未配送成功outbox 1件を照合する。未配送の決定監査3件（詳細1・一覧2）の操作、結果と相関IDを控える。
3. 全発行元を停止した後、対象テナント・資源の旧cursorだけを明示的に無効化する。単なる再起動では代替できない。HTTP停止中に[両系統](../plan/v2-19/db-and-audit.md#L20)を配送する。更新成功は元のイベントID、決定は `decision.` と相関IDで受信を照合する。
4. 契約・ポリシー・マッピングを揃えた同じ統合版を再開する。古いcursorは400、新規の詳細・一覧は200。両照会と同一PATCH再送で元の受領証を確認する。再送時の本文は現行権限で保護し、更新1回・重複配送なしを確認する。上限を確認できない構成では再開しない。
5. 再開後に増えた決定3件（旧cursorの一覧拒否、詳細と一覧の許可）だけを新たに配送する。各段階で受信IDと全試行・保留・リースをDBと突き合わせる。今回は成功1件と決定6件が各1回で完了する正常系であり、障害時は同一IDの再送に備える。

旧セッションのHTTP入口を参照ホストのsrcから外し、[合成試験用](../../examples/reference-host/test/fixture-host.mjs)に隔離した。PAP、所属管理、Workspace/Project、監査配送の固有試験と従来の検証用ベンチで利用する。配布検査の利用側にはこのホストをコピーしない。

## 削除後のローカル検証

下表の919件・179件は2026-12-22のV2-26撤去後に記録した値。削除前は `e997cd5`、撤去差分と本表の初出は [a9c0916](https://github.com/TommyKammy/AccessKit/commit/a9c09165f9063d07accd9a0105864050f4452684)。[V2-27の起点](V2-27-guides.md)も同じ版で、この版の製品lockは下記と一致する。当時の各試験が実行したcheckoutのHEADは本表に記録がなく、初出コミットでの再実行とは断定しない。[REL-14の固定候補](REL-14-candidate.md)の結果は別集計。

macOS arm64、Node 26.13.0、pnpm 12.23.0、PostgreSQL 17.12 UTF8。製品lockのSHA-256は `0840527f395be327117a4e1212ebca586641893b7828155d4455bf1285ed14f1`。[CI](../../.github/workflows/ci.yml)からsparse checkoutを外し、旧3ディレクトリ、旧入口と専用workflow 2本の不在を検査する。actionlint合格。

同じ候補を依存・生成出力のない新規チェックアウト3か所に展開し、各環境で `pnpm install --offline --frozen-lockfile --ignore-scripts` を実行した。さらにGit履歴のない展開先でも `build:validators`、`build:ticket`、`build:project`、`check:generated`、`build`、`check:boundaries` の順に実行し、追跡対象の内容に差がないことを確認した。

| seed / AK_RUNS | pnpm run test | pnpm run test:postgres | 同コマンドのGate | 本人HTTP生成 | 更新確定 |
|---|---:|---:|---:|---:|---:|
| 20261203 / 2,000 | 919 | 179 | 4 | 2,000 | 52 |
| 20261220 / 500 | 919 | 179 | 4 | 2,000 | 67 |

両系列とも失敗・省略0。生成はGateの内数。実PGは撤回試験を1件追加した。

- `pnpm run test:presidio` は起動確認6件、冷起動・両方の再起動2回・各単独再起動で一覧と詳細が初回200。各回でAnalyzer 31件、Anonymizer 20件、決定監査2件。検出・非検出各3、応答不正・期限・停止各2、Projectの検出・停止時取消も合格した。
- `pnpm run test:ticket` は生成照合、詳細4判断、一覧途中の拒否、停止時の取消、再起動後の受領証のみの再送と配送を確認した。
- `pnpm run package:check` を `--offline` で標準・`--ticket-postgres` の2通り実行し、各13 tarball、25 bundle、Web 9単位（Node・ブラウザ向けbundle・workerd）、Gateway単独と利用側の型検査が合格した。PG付きでTicket、Project、分類変更と配送を検証。[照合](../../scripts/check-distribution.mjs)で両構成の配布物のSHA-256一致と利用側lock 3構成を確認した。
- `pnpm run sbom:workspace` は導入分59コンポーネント。製品lockの変更なし。外部の依存照会は追加実施していない。
- `pnpm run bench` と `pnpm run bench:dlp` は各3回、既定の1,000サンプル設定で予算内。正式な性能比較や追加最適化は実施していない。

変更後のGitHub Actions、定期起動、実ホストでの受入、公開の判定は未実施。旧Week 6はNO-GOのまま。次は[初回リリース計画](../plan/first-release.md)のV2-27で現行手順と履歴の整理を行う。
