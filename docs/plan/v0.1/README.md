# AccessKit — 開発開始パック v0.1

2026-12-03 JST | Rev. v0.1.1（設計レビュー反映） | Status: 開発企画・基本設計（G0着手用） | 対象: Apple Silicon（arm64）macOS開発機

## Mission

成熟したOSSを組み合わせ、企業向けアプリケーションに必要な認可・データ保護・セキュリティ制御を統一された契約で提供する、軽量な組み込み型セキュリティ基盤。

AccessKitは認可エンジンの再発明ではない。CASLを第一候補として利用し、信頼境界、テナント分離、強制拒否、型付きポリシー、構造化データの許可リスト投影、DLP、適用制御を独立したSDKとして整備する。外部OSS向けには限定APIのHeadless Facadeを追加する。監査ログの保管・検索はRetraced、認証は既存IdP／Better Auth、業務判断と承認は業務ワークフロー基盤、会話表示はホストのUI部品に任せる。

**初期の到達点（I1）:** 合成データだけを使う、既存業務ホスト相当の参照ホストで、同一テナント／所有者／ロールによる認可、一覧、項目制御、書込制御、権限失効、監査outboxを実証する。Onyx CEへの統合はその次のI2。任意のOSSのEnterprise機能を無改造で代替できるとは主張しない。

## 読む順序

| ファイル | 用途 |
|---|---|
| [AGENTS.md](AGENTS.md) | Codex／Opus等の作業規約・最初の指示 |
| [01_Product_and_Architecture.md](docs/01_Product_and_Architecture.md) | 製品境界、要求、アーキテクチャ、責務と非目標 |
| [02_OSS_Selection_and_ADR.md](docs/02_OSS_Selection_and_ADR.md) | 依存選定、ライセンス、G0の採否条件、ADR |
| [03_Authorization_and_Policy.md](docs/03_Authorization_and_Policy.md) | ポリシー意味論、CASL接続、権限失効、一覧と更新 |
| [04_Data_Protection_and_Enforcement.md](docs/04_Data_Protection_and_Enforcement.md) | 許可リスト投影・マスキング・Detector・適用契約 |
| [05_Gateway_and_Integrations.md](docs/05_Gateway_and_Integrations.md) | Hono/jose、Onyx、既存業務ホスト、Retraced、業務ワークフロー基盤との接続 |
| [06_Threat_Model.md](docs/06_Threat_Model.md) | 脅威、強制点、失敗時の方針、残余リスク |
| [07_Development_Environment.md](docs/07_Development_Environment.md) | 開発環境（Apple Silicon）、CI、配布・運用 |
| [08_Quality_and_Acceptance.md](docs/08_Quality_and_Acceptance.md) | テスト戦略、性能目標、受入条件、停止基準 |
| [09_Workplan.md](planning/09_Workplan.md) | Phase、Issue、依存、作業手順、ゲート |
| [10_OSS_Sources.md](docs/10_OSS_Sources.md) | 上流の参照元、確認事項 |
| [11_Public_Contracts.md](contracts/11_Public_Contracts.md) | TypeScript公開契約候補、判定優先順位、JSON例の意味 |
| [12_Security_Invariants.md](docs/12_Security_Invariants.md) | セキュリティ不変条件（INV-xx）の索引 |
| [docs/adr/](docs/adr/) | ADR-012〜018の草案（catalog、判定優先順位、主体種別、compile分離、epoch二層、CASL責務、運用指標） |
| [policy.schema.json](contracts/policy.schema.json) | 制限されたPolicy JSON Schemaの提案 |
| [catalog.schema.json](contracts/catalog.schema.json) | ホストcatalog（登録role/type/action/属性/field）のJSON Schema提案 |
| [catalog.example.json](fixtures/catalog.example.json) | 合成catalog |
| [policy.example.json](fixtures/policy.example.json) | 合成ポリシー |
| [authorization-cases.json](fixtures/authorization-cases.json) | 独立した期待値の合成受入ケース（F01〜F32） |
| [policy-invalid-cases.json](fixtures/policy-invalid-cases.json) | 不正policyの期待値（P01〜P16、JSON Patch） |
| [issue-backlog.csv](planning/issue-backlog.csv) | Issue取り込み用（作成済みIssueではない） |
| [acceptance-matrix.csv](planning/acceptance-matrix.csv) | 受入条件の一覧・追跡用 |
| [MANIFEST.sha256](MANIFEST.sha256) | パック内ファイルのSHA-256（自身を除く） |

## 決定と留保

- 確定方針：成熟したOSSを依存／外部Providerとして利用し、独立した公開契約で組み合わせる。Forkは原則行わない。
- 推奨初期構成：TypeScript ESM、CASL、Ajv（信頼済みSchemaの事前生成）、@pinojs/redact（必要時のみ）、fast-check（dev）。Hono/jose、Secretlint、Presidio、Retracedは別Phase・別依存。純粋なcoreは外部runtime依存0、CASL込み全体をゼロ依存とは呼ばない。
- 開発機はApple Silicon（arm64）のmacOS。実際の空き容量・macOS・Node・コンテナ実行環境はG0で確認。初期から大規模VMやGPU環境を必須にしない。
- API・Schema、性能予算、テストデータは設計案。実装済みの製品、lockfile、検証済み依存組合せ、稼働環境ではない。バージョンと工数はG0で実測・固定。
- AccessKitはライセンスチェックの解除、EEコードの転用、RBACの迂回を行わない。Onyx CEの限定的な正規利用のみ。
- パックの扱い（提案）: リポジトリ初期化時に `docs/plan/v0.1/` へ取り込んで凍結し、以後の変更はリポジトリ内のADRと契約・fixtureの差分で行う（07 §3）。

## 変更履歴

- **v0.1.1-public（2026-12-03）**: 公開リポジトリ向けに、社内システム名・社内プロジェクト名と開発機の構成（機種・メモリ等）を一般名へ置き換えた版。社内プロジェクトへのリンクと、その採用版への言及は削除した。内容の意味は変えていない。MANIFEST.sha256は本版で再生成。
- **v0.1.1（2026-12-03）設計レビュー反映**: catalog契約とfixtureを追加（ADR-012）。判定優先順位と未登録入力の扱いを固定（ADR-013）。ruleに`principalKinds`を追加し、principal IDを種別横断で一意に（ADR-014）。`compilePolicy`と`authorize`を分離（ADR-015）。epochをtenant policy／principalの二層に（ADR-016）。CASLの責務評価と参照matcherによる差分試験をG0へ追加（ADR-017）。運用指標portを追加（ADR-018）。fixtureにin/eq（string・integer）、service主体、優先順位、未登録入力のケースと不正policyケースを追加。scalarのbyte上限とschemaの文字数の差、Ajv draft 2020を明記。shadow比較をAND合成と明確化。I0（薄い縦切り）を追加し、Retraced実結合をI1-09へ分離。Node 24/26の選択をG0-01へ。不変条件の索引（docs/12）、役割の実体（09 §1）を追加。変更前の状態は `../AccessKit_Development_Pack_v0.1.orig.tar.gz`。

## 開発開始時の指示

AGENTS.mdを読んだうえで、G0-01から着手する。設計変更はADRに残す。まずG0で依存採否、パッケージ境界、最小Policy契約と再現可能なテストを確定し、A1へ進める計画を提示する。実装を明示的に依頼された範囲では、承認済みの通常Issueを自律的に進めるが、本番接続・公開・リモート変更・実データの取込み・重大な信頼境界変更は別承認。
