# 設計と検証の履歴

[現行の開発手順](../README.md) · [統合先の ADR](../adr/README.md) · [初回リリース計画](../plan/first-release.md)

このページでは、判断を下した当時の構成と結果をたどれます。旧コマンドや旧依存を現在の開発環境に追加する必要はありません。

## 同じ番号の ADR を区別する

| 番号 | 現行リポジトリの決定 | 旧 Option D の記録 |
|---|---|---|
| 001 | [CASL を無改造の Provider として採用](../adr/ADR-001-casl-provider.md) | [契約に既存の保証と検証資産を継承](option-d/option-d-001.md) |
| 002 | [純粋な core とアダプターを分離](../adr/ADR-002-pure-core-and-adapters.md) | [共通 HTTP API の追加最適化を保留](option-d/option-d-002.md) |

旧2件は2026-12-20に PO が採択しました。引用時には「旧 Option D ADR-001」のように系統を付けます。統合後の提供範囲は [ADR-064](../adr/ADR-064-first-release-policy.md)、入出力と責任分界は [ADR-066](../adr/ADR-066-public-api.md)、Facade の配置は [ADR-070](../adr/ADR-070-private-route-registration.md) を参照してください。

### 旧 Week 6 の判断

**NO-GO を維持しています。** 旧 ADR-002 が記録した正式比較で、詳細取得の3組目の p95 は CASL 基準 2.690125 ms、候補 8.392792 ms でした。差は +5.702667 ms で、G3 の +5 ms を超えています。近接測定は補足診断です。G5 の実ホスト観測は対象と期間の指定を待っています。通常の CI 合格や統合版での合成試験でこの判定を更新しません。

旧判定器の再現と、統合版で同等条件を確かめてから行う正式比較は[別々の手順](../plan/v2-23/migration.md)で扱います。英語の合成例を超える検査、MCP と代理実行の再開、実ホスト切替、公開にはそれぞれの判断が必要です。

## 設計と証拠をたどる

| 段階 | 当時の判断・検証記録 |
|---|---|
| 初期設計 | [凍結版](../plan/v0.1/README.md)・[G0 判定](../measurements/G0-05-gate-report.md)・[既存ホスト適用](../measurements/DOC-01-fit-gap-review.md)・[初回範囲](../measurements/DOC-12-v0-1-release-scope.md) |
| 参照実装 | [監査配送](../measurements/I1-09-retraced-real.md)・[PG での併用検証](../measurements/I3-02a-shadow-and-dual.md)・[併用条件](../adr/ADR-054-shadow-evaluation-and-dual-enforcement.md)・[初期レビューの扱い](../measurements/DOC-17-review-findings.md) |
| [PR #104](https://github.com/TommyKammy/AccessKit/pull/104) | [選別と初回保留](../measurements/V2-01-intake.md)・[依存の是正と再審査](../measurements/V2-02-dependencies.md)・[独立環境、CI 失敗、R-01〜09 の是正](../measurements/V2-03-workspace.md) |
| [PR #105](https://github.com/TommyKammy/AccessKit/pull/105) | [Ticket 比較19件](../measurements/V2-04-reference-comparison.md)・[契約](../measurements/V2-05-contract.md)・[詳細](../measurements/V2-06-ticket-detail.md)・[一覧](../measurements/V2-07-ticket-list.md)・[更新と受領証](../measurements/V2-08-ticket-write.md) |
| [PR #106](https://github.com/TommyKammy/AccessKit/pull/106) | [設計と移植の各記録](../plan/first-release.md)・[保証照合表](../plan/v2-22/guarantees.md)・[試験移設](../measurements/V2-23-migration.md)・[依存審査](../measurements/V2-24-workspace.md)・[CI 統合](../measurements/V2-25-ci.md) |
| 重複の撤去 | [同一ツリーの Actions、復元、操作の撤回、旧入口の隔離](../measurements/V2-26-cleanup.md)・[文書整理と新規環境での検証](../measurements/V2-27-guides.md) |

### レビューごとの指摘と修正

指摘番号は各レビュー内の番号です。候補が変わった場合の判定は、その候補の記録に限って読みます。

- **V2-04〜08**　[最初のレビュー](../review/V2-04-08-1363edd.md) → [初回修正](../measurements/V2-04-08-review-fixes.md) → [再レビュー](../review/V2-04-08-3d54c9e.md) → [カーソルと配送](../measurements/V2-04-08-review-fixes-2.md) → [再レビュー](../review/V2-04-08-fa85a3e.md) → [締切とリース](../measurements/V2-04-08-review-fixes-3.md) → [再レビュー](../review/V2-04-08-556bc34.md) → [PATCH の締切](../measurements/V2-04-08-review-fixes-4.md) → [最終候補](../review/V2-04-08-456a2e1.md)
- **V2-09〜25**　[R-01〜04](../measurements/V2-09-25-review-fixes.md)・[R-05〜06、C-01](../measurements/V2-09-25-review-fixes-2.md)・[R-07〜08](../measurements/V2-09-25-review-fixes-3.md)・[R-09〜10、C-02](../measurements/V2-09-25-review-fixes-4.md)・[R-11 と最終検証](../measurements/V2-09-25-review-fixes-5.md)
- **V2-26〜27**　[独立レビュー](../review/V2-26-27-efadccf.md)・[撤回試験と出典の修正](../measurements/V2-26-27-review-fixes.md)

## 旧資料の保存先と照合

過去の指摘や測定の根拠は各候補のコミットで読みます。たとえば V2-08 の比較用 CI は、[指摘時の詳細のみ](../review/V2-04-08-1363edd.md#L58)、[一覧・更新を追加した修正](../measurements/V2-04-08-review-fixes.md#L19)、[修正後の再確認](../review/V2-04-08-3d54c9e.md#L65)の順に追えます。

旧 workspace の削除直前を [e997cd5](https://github.com/TommyKammy/AccessKit/commit/e997cd51ee06c00a06bf88283c9eb51cd5f42267) に固定しました。旧 ADR 2件は本ディレクトリに出典付きで保存し、以下の10件は同じ版の原文を参照します。

- **当時の入口と作業規約**　[AGENTS.md](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/AGENTS.md)・[CLAUDE.md](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/CLAUDE.md)・[README.md](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/README.md)
- **比較の背景・脅威・計画**　[v2-review-and-decision-background.md](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/background/v2-review-and-decision-background.md)・[d03-host-contract.md](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/plan/d03-host-contract.md)・[d03-measurement-protocol.md](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/plan/d03-measurement-protocol.md)・[d10-scope.md](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/plan/d10-scope.md)・[option-d.md](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/plan/option-d.md)・[upstream-integration.md](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/plan/upstream-integration.md)・[THREAT_MODEL.md](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/security/THREAT_MODEL.md)

[V2-01 の持込み範囲](../measurements/V2-01-intake.md)に従い、旧測定原票135件は元の保管先に残します。公開版の記録は原票一式を含みません。再現に必要な旧5単位、基準実装、専用 workflow、両 lock は [V2-13 の復元表](../plan/v2-13/deferred-mcp.md)の `e35bfe8` を使います。削除直前までの差は統合計画のみです。

履歴のあるリポジトリのルートでは、次のコマンドで出典と対応表を照合できます。どちらもサービスの起動や旧依存の導入は行いません。

```bash
node docs/history/check.mjs
node docs/plan/v2-22/check.mjs
```
