# 既存AccessKitへの段階統合計画

**[ADR-062](../../../docs/adr/ADR-062-one-accesskit.md)に基づき、v1にv2を統合し、一つのAccessKitとして提供する。** 統合先は [TommyKammy/AccessKit](https://github.com/TommyKammy/AccessKit) の `main`。最初の到達点は、v1の保証を比較できる状態に保ったまま、同じリポジトリ内でv2を独立してビルド・検証できる状態とする。[ADR-002](../adr/ADR-002-pause-performance-tuning.md) の性能最適化の保留を維持する。

## 既存側での採択と審査状況

[ADR-061](../../../docs/adr/ADR-061-staged-v2-integration.md)を同居と参照比較の決定の正本とする。[V2-01の選別](../../../docs/measurements/V2-01-intake.md)、[V2-02の再審査](../../../docs/measurements/V2-02-dependencies.md)、[V2-03の同居検証](../../../docs/measurements/V2-03-workspace.md)を順に記録した。今後のv2変更はこのリポジトリの `v2/` で行い、元の候補は出所照合用に保存する。

| 本計画 | 既存側のADR-061 | 扱い |
|---|---|---|
| 1　方針と対応表 | 決定本文と責務別の比較条件 | 採択済み |
| 2　同居と検証 | Decision 1 | V2-03で独立workspaceとCIを追加。[PR #104](https://github.com/TommyKammy/AccessKit/pull/104)をマージし、mainの既存CIとv2 CIの全5ジョブ成功を確認 |
| 3　参照ホストでの比較 | Decision 2 | [V2-04](../../../docs/measurements/V2-04-reference-comparison.md)で合成比較を実施。正常19件で一致9件、分類済み差分10件。[ADR-063](../../../docs/adr/ADR-063-integrated-ticket-contract.md)で統合契約を採択 |
| 実ホスト以降 | Decision 3 | 今回の採択範囲外。対象・期間は別途指定 |

### V2-02の是正結果

[依存再審査と互換性試験](../../../docs/measurements/V2-02-dependencies.md)でV2-01のnpm依存に関する保留を解消した。既存側の `docs/measurements/V2-02-dependencies.md` に更新後の審査表、SBOM、移設先一覧を記録した。既存の参照アプリとv2の両方で `@hono/node-server` 2.1.11を確認した。

V2-03でCIの参照固定、実効workflowの候補識別、公開用の記録選別、使い捨て環境の分離を行った。依存審査の合格と同居・製品の受入は別々に記録する。前候補の独立レビューはNO-GO。新候補の総合判定は未実施で、実ホスト観測と日本語・混在文の提供保留が残る。

## 統合の起点

- V2-03着手前の `origin/main` は [ab926d798ab0892f7f16d496b88c6391dfbd9f20](https://github.com/TommyKammy/AccessKit/commit/ab926d798ab0892f7f16d496b88c6391dfbd9f20)。[Option Dの比較基点](../background/v2-review-and-decision-background.md#どの時点を比較したか) からPR #103が加わった。[RV-08](https://github.com/TommyKammy/AccessKit/blob/ab926d798ab0892f7f16d496b88c6391dfbd9f20/docs/measurements/RV-08-gateway-close.md) で、Gatewayが本文を読む前に拒否し、未読の本文が残り得る場合に接続を閉じるようになった。統合後もこの挙動と試験を保持する。
- V2-03着手時の `origin/main` はこの基点と一致した。[移設元の一覧](../../../docs/measurements/V2-02-files.csv)にある153件を照合した。PR #104のマージ `30c28f1` とレビュー対象 `3ffe772` のGit treeが同一であることを確認し、ここをV2-04の比較基点とした。

## 変更の分け方

各段階を既存側の「1 Issue = 1 delta」に沿って分割し、差分ごとに受入結果と残課題を記録する。push、PR作成、外部接続、公開はそれぞれ明示指示を受けて行う。

| 順序 | 変更案 | 次に進む条件 |
|---|---|---|
| 1　方針と対応表 | 既存側のADR-061でv2の配置、保守責任、互換性、撤回方法を定めた。既存のADR-001・002、凍結済み `docs/plan/v0.1/` は保持する | POが方針を採択済み。Gateway、委任、一覧、投影、監査配送、失効、DLPについて、既存側に残す責務とv2で再検証する期待値を明記 |
| 2　同居と検証 | ルートの製品workspaceの外に `v2/` を設け、5パッケージ、参照例、試験、計測器を移す。v2のADRは `v2/docs/adr/` に置き、既存側のADRから参照する | 下記の分離を確認。既存CIが通り、v2を独立検証できる。失敗・不足を含めて候補を識別でき、既存の公開API・配布物・既定経路に変更がない |
| 3　参照ホストでの比較 | 同じ入力・同じ状態で既存判定とv2の判定、行と項目の差を比較する。書込と通常監査の実行主体は既存側に限定する | 既存の応答bytes、更新、監査への影響がなく、全差分を説明でき、観測欠損・評価エラーが各0件。比較停止後も既存経路だけで動作することを試験 |

## 同居後の開発順序

以下は実装計画。各段階で採用するAPI、パッケージ構成、実行環境は個別の設計判断として残す。

| 作業 | 成果物と完了条件 |
|---|---|
| V2-04　保証の比較 | Ticketの詳細・一覧・PATCHを合成データ、同じ権限版、独立した期待表で照合する。判定、行・項目、失効、監査と障害時の差を分類する。v1固有の受領証・配送とv2固有の委任・配列投影は別に試験し、比較対象外を合格に数えない。[試験と結果](../../../docs/measurements/V2-04-reference-comparison.md)を記録済み |
| V2-05　統合契約の設計 | 制限行の拒否と担当者条件、失効時の空一覧と拒否、開示項目、更新時の受領証と監査を優先する。操作ごとにv1とv2の保証、採用する契約、責任を持つ実装、置換・廃止候補、回帰試験を対応付ける。APIの破壊的変更と安全性への影響を分けて審査する。Node・Web標準の境界、依存方向、配布案も示す。[統合契約](../../../docs/plan/v2-05/ticket-contract.md)と[設計検証](../../../docs/measurements/V2-05-contract.md)を作成。2026-12-21にPOが提案どおり採択 |
| V2-06　詳細 | [合成ホストでの検証記録](../../../docs/measurements/V2-06-ticket-detail.md)。担当者と制限区分を別々に保存する一時SQLiteで、3項目の保護、失効、監査と応答確定を検証。実Presidioで通常・検出・障害を確認 |
| V2-07　一覧 | [一覧の検証記録](../../../docs/measurements/V2-07-ticket-list.md)。一時PG上のBearer経路で全ページと詳細の許可集合・項目bytesを照合。事前絞込み、cursorの束縛、失効・監査失敗時の取消、実Presidioでのページ単位の保護を確認 |
| V2-08　PATCH・照会 | [更新・照会の検証記録](../../../docs/measurements/V2-08-ticket-write.md)。一時SQLiteとPGで更新後の再認可・保護、受領証・監査の同時確定、再送と配送を検証。実Presidioで検出・障害による取消と受領証のみの再送応答を確認。MCP・委任の採否は別途審査する |
| V2-09　初回リリース方針 | [PR #105](https://github.com/TommyKammy/AccessKit/pull/105) のマージ後、[ADR-064](../../../docs/adr/ADR-064-first-release-policy.md) を2026-12-21にPOが提案どおり採択。公開操作と実ホストへの導入は別判断 |
| V2-10　統合アーキテクチャ | [ADR-065](../../../docs/adr/ADR-065-unified-architecture.md) と[移植対応表](../../../docs/plan/v2-10/migration-map.md)を2026-12-21にPOが提案どおり採択。両workspaceの依存境界は維持する |
| V2-11　公開API | [ADR-066](../../../docs/adr/ADR-066-public-api.md)と[公開API仕様](../../../docs/plan/v2-11/public-api.md)を2026-12-21にPOが提案どおり採択。[利用側試験](../../../docs/measurements/V2-11-public-api.md)は当時のルートの13パッケージで実施 |
| V2-12　実行環境 | [ADR-067](../../../docs/adr/ADR-067-runtime-support.md) と[検証表](../../../docs/plan/v2-12/runtime-matrix.md) を2026-12-21にPOが提案どおり採択。[現行構成の検証](../../../docs/measurements/V2-12-runtime.md)は両workspaceで実施。移植中のv2はNode 22.12.0、PG 16とworkerdの検証を維持する |
| V2-13　対象外の扱い | [ADR-068](../../../docs/adr/ADR-068-deferred-mcp-delegation.md) と[保存表](../../../docs/plan/v2-13/deferred-mcp.md)を2026-12-21にPOが提案どおり採択。[固定履歴からの復元](../../../docs/measurements/V2-13-scope.md)を確認した。移植中はv2の代理・MCP試験を維持し、初回製品には含めない |
| V2-14　契約生成 | [定義専用のcontract](../../../docs/plan/v2-14/contract.md)をルートに追加。[旧workspaceなしの生成と独立期待表の照合](../../../docs/measurements/V2-14-contract.md)を確認した。同名の旧パッケージは従来の試験用に隔離する |
| V2-15　認可 | [ルートのcoreに候補選択を集約](../../../docs/plan/v2-15/authorization.md)。本人HTTPの行・項目判定、一覧SQL、並行変更を[検証済み](../../../docs/measurements/V2-15-authorization.md)。旧authz-caslは移植元の回帰試験に残す |
| V2-16　保護 | [ルートで封印を集約](../../../docs/measurements/V2-16-protection.md)。[ADR-069](../../../docs/adr/ADR-069-structured-read-protection.md)を採択し構造化読取と部分マスクを移植。旧protectの試験を維持 |
| V2-17　DLP | [起動5条件と実Presidioの検証](../../../docs/measurements/V2-17-dlp.md)をルートへ移植。Ticketの実サービス試験は旧workspaceなしで実行できる。D3未承認につき検証専用 |
| V2-18　強制処理 | [Ticketの共通経路と取引内の応答準備](../../../docs/plan/v2-18/enforcement.md)をルートで実装。[検証記録](../../../docs/measurements/V2-18-enforcement.md)。ADR-070採択によりFacadeをGatewayに統合し経路登録を非公開化 |
| V2-19　DBと監査 | [Ticketの取引と監査配送](../../../docs/plan/v2-19/db-and-audit.md)をルートで実装。確定応答の喪失と配送再開を[実DBで検証済み](../../../docs/measurements/V2-19-db-and-audit.md) |
| V2-20　参照ホスト | [Ticketの設定・DDL・監査配送](../../../examples/reference-host/README.md)をルートの例に移設。設計文書に依存せず実tarballで4操作を[検証済み](../../../docs/measurements/V2-20-ticket-host.md) |
| V2-21　第2資源 | [Project](../../../docs/plan/v2-21/project.md)で旧D10との違いを明記。分類変更後の開示・更新・再送・監査を[実DBと実tarballで検証済み](../../../docs/measurements/V2-21-project.md) |
| V2-22　保証の照合 | [旧試験と統合先の対応表](../../../docs/plan/v2-22/guarantees.md)に本人HTTPの保証と代理・MCPの保留範囲を記載。[旧比較と退避試験](../../../docs/measurements/V2-22-guarantees.md)で削除条件を確認 |
| V2-23　試験の移植 | [本人HTTPの試験と計測手順](../../../docs/plan/v2-23/migration.md)をルートに移設。[旧構成なしの検証と固定履歴の復元](../../../docs/measurements/V2-23-migration.md)を確認 |
| V2-24　workspace統合 | [ルートで製品構成を一本化](../../../docs/plan/v2-24/workspace.md)し、[利用側の固定lockを検証](../../../docs/measurements/V2-24-workspace.md)。移植元の独立lockは再現用に維持 |
| V2-25　CI再編 | [ルートの検証6ジョブと既存CIの対応](../../../docs/plan/v2-25/ci.md)を整理。[実行結果](../../../docs/measurements/V2-25-ci.md)のうちGitHub上の確認は残る。旧2本を維持 |
| V2-26以降の案 | [ルートの初回リリース計画](../../../docs/plan/first-release.md) で管理する。CI置換と撤回試験を経て、公開候補の作成前に `v2/` を廃止する。現行の分離とWeek 6の判定は維持する |

## 同居時に守る境界

- **ビルドと依存**　ルートの14パッケージはNode 26.13.0以上の26系、v2の5パッケージはNode 22.12以上で別々に検証する。双方ともpnpm 12.23.0を使用し、workspace、lockfile、TypeScript設定、依存境界検査を分ける。[既存側のADR-019](https://github.com/TommyKammy/AccessKit/blob/ab926d798ab0892f7f16d496b88c6391dfbd9f20/docs/adr/ADR-019-supply-chain-install-policy.md)に従い、外部依存の版の固定、公開後14日の待機設定、依存審査、SBOM、lifecycle scriptの禁止を維持する。v2の製品コードは旧版に依存させず、既存製品にもv2を自動で組み込まない。
- **CIと証拠**　[既存CI](../../../.github/workflows/ci.yml)と[v2専用CI](../../../.github/workflows/accesskit-v2.yml)は独立して実行する。[候補識別処理](../../scripts/candidate.ts)はリポジトリ相対のパスで実効workflowとv2入力を検証コピーに収録する。旧測定値は新候補の合格証拠に流用しない。
- **代理実行**　[既存側のADR-036](https://github.com/TommyKammy/AccessKit/blob/ab926d798ab0892f7f16d496b88c6391dfbd9f20/docs/adr/ADR-036-actor-and-delegation.md)は保留中。隔離したv2の合成試験で扱い、既存製品での代理実行を有効にしない。
- **撤回**　同居段階ではv2追加分と専用CIを独立して取り消せるようにする。参照比較で副作用や欠損があれば比較を止める。既存の公開名、入口、データ、監査配送を維持する。

リポジトリ内の同居はWeek 6の進級を意味しない。実ホスト観測は[対象・期間の指定と運用合意](d03-host-contract.md#4-d11のpo判断票)を待つ。統合製品の公開は[ADR-064](../../../docs/adr/ADR-064-first-release-policy.md)に従いPOが別途判断する。Option Dの進級、二重強制、切替、旧版の終了は[ADR-001](../adr/ADR-001-why-accesskit-v2-over-raw-casl.md)と[段階移行計画](option-d.md#段階移行)に従って個別に判断する。
