# 09 | 実装ワークプラン v0.1

## 1. 開発運営

POは製品目的・信頼境界・採用判断を決定、実装AI（Codex/Opus等）は設計・実装・試験、独立レビュアーは反例・公開契約・安全性を確認する。少人数＋AI体制を前提に、役割の実体を次のとおり提案し、G0-05で確定する。

| 役割 | 担い手（提案） | 条件 |
|---|---|---|
| PO | プロジェクトオーナー本人 | 上流採否、信頼境界、ADR採否、Gate判定、実環境接続・公開 |
| 実装 | 実装AIセッション | 1 Issue = 1 delta。自分の変更をレビュー済みとしない |
| 独立レビュー | 実装とは別のモデルまたは別セッションのAIレビュー（実装の会話履歴を渡さず、Issue・差分・契約・fixtureだけを渡す） | 各PR。指摘と未確認範囲を記録 |
| 人間レビュー | PO | INV-xxに関わる変更、ADRの採否、Gate判定、P0/P1指摘の解消確認 |1 Issue = 1 delta。parallel作業は独立ファイル/契約に限定し、共有型・schema・lockfileを無調整で同時変更しない。各Phaseの合否は08とacceptance-matrix.csv。issue-backlog.csvは候補でありGitHubに登録済みではない。

## 2. Phaseと依存

| Phase | 成果物 | 次に進む条件 |
|---|---|---|
| G0 | 環境、上流PoC、採否、ADR、依存と再現手順 | Q01〜02、契約fixture一致、PO設計判断 |
| A1 | core、validator/compile、CASL adapter、role/tenant/kind/field判定、判定優先順位 | A01〜12、Q03、公開契約・配布の最小確認 |
| I0 | 参照ホストの単体GET 1本を通す薄い縦切り | I00。契約の不備をD1/E1着手前に反映 |
| D1 | JSON allow-list projection、mask、write DTO検証 | D01〜04、unknownのfail closed |
| E1 | host SDKの決定統合・封印・非同期世代・運用指標 | E01〜05、正しい停止・監査証跡 |
| I1 | 既存業務ホスト相当の参照host（TicketからProjectへ）、実SQLite、一覧、更新、二層epochの失効、outbox、監査portのmock契約 | I01〜08・I10。初期SDKの利用可能判断。Retraced実結合（I1-09/I09）未実施ならConditional Go |
| G1 | Hono限定routeとjose identity、HTTP上限 | G01〜06、mock upstreamで閉鎖性確認 |
| D2 | 定型Detectorと非同期port | L01〜05、検出評価・必須停止契約 |
| I2 | Onyx CE用のITSM L1公開corpus facade | O01〜04。実機での認証・データ隔離、回答の非重複 |
| D3 / D4 / U1 | Presidio / NeMo / 管理UI（個別承認） | 実需・精度・ライセンス・安全な公開契約 |

G1/D2はE1以降に設計・mock試験を並行してよいが、I2の本物接続はI1/G1/D2の完了後。I1が初期ゴール。PDPを実装しながら汎用Gateway、独自IAMやDLPモデルを並行開発しない。Onyx接続の認証可否はG0で文書確認を先行し、I2に向けた実機判断を残す。

## 3. 最初の作業サイクル

G0-01: 現在のMac環境と作業ディレクトリを確認。変更なしで記録。Node 24/26の選択と`node:sqlite`のstability、本パックのリポジトリ取込み方針（07 §3）を決める。G0-02: 依存候補と最新のsecurity advisory、license、保守状況（Retracedを含む）、arm64、Node/ESM互換を評価。G0-03: CASLの小型PoC（試験用隔離directory、実装を製品coreに混ぜない）、独立fixture（catalog・policy-invalid-cases含む）、拒否優先とfield、参照matcherとの差分とCASL責務評価（ADR-017）。G0-04: `ajv/dist/2020`の生成validator、byte上限の意味検証、redact、配布物・性能予算の初期計測。G0-05: ADR（001〜011とdraftの012〜018）の採否、役割の確定、最小A1設計、APIの確定、テスト計画。G0を終えるまで他モジュールの実装を開始しない。

## 4. Issueの完了定義

- 指定された契約・責務のみに変更を限定、公開API変更は記録。
- 独立fixtureと対応受入ID、正常系・拒否系・境界をテスト。バグ修正は回帰テストを追加。
- 新規依存は固定version、lock、license、SBOM、影響を報告。無関係な依存更新を混ぜない。
- build/typecheck/対象試験と関連回帰を実行し、未実行は理由。配布に関わる変更は実tarball consumer。
- 実験データ・ログは合成のみ、テスト所有のリソースをcleanup。運用上の残余リスクとrollbackを記載。

## 5. 目安と見積り

実装者数、AI稼働率、環境差、上流制約が未確定のため期間・人日を確約しない。G0で各IssueをS/M/Lに見積もり、Lは検証可能な小差分へ分割する。バックログのphaseと依存からcritical pathを作成。優先順位は G0→A1→I0→D1→E1→I1、次にG1/D2→I2。I0は契約をホスト側から早期に検証するための小さな縦切りで、D1/E1のAPI設計に反映してから先へ進む。G0はtime-boxを置く（G0-01でPOが日数を決め、超過時は未解決事項を列挙してConditional Go/No-Goを判断）。高度なDLPやUIはI2の完了要件ではない。

## 6. 進捗報告テンプレート

```
Phase / Issue / commit:
実装したこと:
契約・依存変更:
受入IDと結果（pass/fail/not-run）:
実行コマンド・環境・証跡:
残余リスク・未検証:
次のIssue / blocker:
```

PO判断が必要なのは、上流採否変更、信頼境界の変更、対象データ拡大、互換性破壊、実環境接続・公開。承認済みの通常実装ごとに同じ承認を繰り返す必要はない。独立レビューではコード・契約・有限の反例を根拠に判断し、未確認範囲を明記。
