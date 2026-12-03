# 01 | 製品要求・基本アーキテクチャ v0.1

## 1. 背景・目標

企業向けOSSでは、コミュニティ版がコア機能を提供しても、高度な認可・監査が別ライセンスになる場合がある。AccessKitは合法的に利用できる公開APIを前提に、自作ホストと外部OSSを接続する際の認可・情報保護の重複開発を削減する。単なるライセンス費削減に留まらず、認可モデル・強制適用の共通化が主目的。対象は既存の業務ホスト、ITSM、AIアプリ基盤、人事システム、ファイルカタログなど。最初は既存業務ホスト相当の合成参照実装、次いでITSM用Onyx CEの公開ナレッジFacadeで検証する。

## 2. 責務と正本

| コンポーネント | 責務 | 非責務 |
|---|---|---|
| IdP/Better Auth | 認証、セッション、発行・失効 | 業務リソースの最新認可 |
| Host/PIP | 主体、所属、ロール、リソース属性、権限版、業務DBの正本 | 認可ライブラリの独自再実装 |
| AccessKit core | 公開契約、必須制約、判定統合、エラー意味論 | DB、HTTP、UI、JWT暗号処理 |
| CASL Provider/PDP | 制限された通常許可ルールの評価 | テナント境界の最終強制、監査配送 |
| Protection | 許可されたデータの投影・マスキング、Detector判定 | 上流のアクセス制御の代替 |
| Enforcement/PEP | ホスト内／Facadeで認可・投影・検査を正順序で適用 | 業務commit、任意プロトコル透過 |
| Host/PAP | 定義管理、公開、有効化、RBAC付与・失効 | AccessKit内蔵のユーザーDB |
| Host outbox + Retraced | 確定操作の証跡、配送、保管、検索、閲覧認可 | PDPが許可しただけで操作完了とみなすこと |
| 業務ワークフロー基盤 / L1 Gateway | 業務判断、回答可否、承認、ワークフロー、AI回答品質 | 最終アクセス認可 |
| ホストのUI部品（会話表示等） | 既に認可されたDTOの表示・入力 | セキュリティ境界 |

## 3. 設計原則（Must）

1. **Composition over reinvention**：上流を無改造利用する。依存は必要なパッケージに隔離。選択可能であっても、意味論の異なるProviderを無条件に交換しない。
2. **Headless first**：Node/DOM/HTTP/DBから独立したpure core。ブラウザ向け判定はUI補助のみ。サーバーが最終決定。
3. **Default deny / fail closed**：無許可、評価エラー、未知の版、未対応形式、期限切れ、必要な属性欠落では公開・更新不可。必須Detector停止はfail closed。
4. **Mandatory constraints**：テナント境界、無効主体、強制禁止は通常ロールで上書きできない。管理者も同じテナント。初期はcross-tenant adminなし。
5. **Complete mediation**：単体、一覧、検索、書込、エクスポート、キャッシュ、MCP、ストリーム、別入口を評価。未対応入口は閉じる。外部OSSの直接アクセスを制限する。
6. **Data minimization**：未許可の情報を取得前に除外できるときは除外。出力は既知フィールドのallow-list。フィールド名・件数・引用・エラー・キャッシュも情報。
7. **Versioned, bounded**：不変のpolicy ref、意味論、主体・対象・権限snapshot。入力・評価量・外部応答・deadlineに上限。適用前に最新性を再確認。
8. **Audit evidence, not audit platform**：判定結果と業務実行結果を分離し、機密原文を含まない証跡を返す。ホストが確実に配送する。
9. **Smallest useful scope**：最初は1つのホストの1業務で実証。独自IAM、DLP AIモデル、汎用SQLコンパイラ、WAF、SOC、フルReverse Proxyは作らない。

## 4. 実行時の論理構成

```mermaid
flowchart TD
  U[Client / AI caller] --> P[Host PEP / optional Hono facade]
  I[IdP / verified session] --> P
  DB[Host authoritative resource and membership] --> P
  PAP[Host policy publication] --> P
  P --> C[AccessKit core mandatory checks]
  C --> A[CASL provider]
  P --> Q[Authorized query / domain command]
  Q --> V[Allow-list projection and DLP]
  V --> R[Final freshness check and sealed response]
  R --> U
  P --> O[Host audit evidence and outbox]
  O --> T[Retraced]
  V -. optional detector .-> D[Presidio / local scanners]
  Q -. optional facade .-> X[Isolated Onyx public corpus]
```

図は処理関係であり、全てをマイクロサービスにする指示ではない。CASL等はin-process、Presidio/Onyx/Retracedは任意の独立サービス。実際のPEPはデータ取得と最終返却/commitを所有するホストのコード。

## 5. パッケージ（候補、境界を固定し数は柔軟）

| 名前 | Phase | 実行依存 |
|---|---|---|
| @accesskit/core | A1 | なし。JSON型、契約、固定制約と合成。DOM/Nodeなし |
| @accesskit/provider-casl | A1 | core、@casl/abilityとその解決依存 |
| @accesskit/validator | A1 | core、Ajv生成物/必要なruntime helper。G0で固定 |
| @accesskit/protector-json | D1 | core、必要時@pinojs/redact。投影は独自の小さな処理 |
| @accesskit/enforcement | E1 | core、自前Protection/validator、Provider注入。直接CASL importしない |
| @accesskit/dlp | D2 | core。Detector port、結果統合、上限。重いDetectorなし |
| @accesskit/identity-jose | G1 | core、jose |
| @accesskit/gateway-hono | G1 | enforcement、Hono、必要に応じidentity |
| adapters/retraced, onyx, secretlint, presidio, nemo | I1以降 | 各公開port。coreからの逆依存禁止 |
| element / policy designer | U1 | 任意のWeb Component。ホストPAPと接続 |

core単独に認可Providerは同梱しない。未設定Providerはdeny/error。デフォルトcomposition helperを作る場合も別entryに置き、CASLを使わない利用者へ混入させない。モジュール分割のためのパッケージ増殖は避け、subpathも可。依存の許可方向は adapter→port、provider→core、enforcement→core/port、UI→公開port。禁止: core→adapter、core→業務ワークフロー基盤、core→認証・DB・DOM・ネットワーク。自前パッケージを除いた純粋coreだけを「外部依存0」と呼ぶ。

## 6. 機能段階

| Gate | 最小機能 | 明示的な非対象 |
|---|---|---|
| G0 | 上流PoC・環境・供給網・仕様確定 | 本番コード差替え |
| A1 | 単一resourceのread/update判定、tenant role、owner/group相当の限定ABAC、deny precedence | ReBAC、継承、任意式、管理UI、汎用list |
| I0 | 参照ホストの単体GET 1本をcore+CASL providerで通す薄い縦切り。契約の使い勝手をホスト側から検証 | 一覧、更新、投影SDK、監査 |
| D1/E1 | 閉じたレスポンスSchema、項目別read/write、投影・マスク、PEP | 任意JSONの意味理解、バイナリ、SQL集計 |
| I1 | 参照ホストの単一取得・安全な一覧・更新・失効・audit outbox（Retracedはmock契約まで。実結合はI1-09で別判定） | 既存業務ホストの本番移行、全ORM |
| G1/D2 | JWT境界、限定JSON/text、定型Detector、非stream Facade | 任意proxy、multipart、SSE、WebSocket |
| I2 | 公開コーパス専用Onyx CEのL1回答、根拠・投稿連携 | 混在ACLコーパス、管理Action、過去チケット丸ごと索引化 |
| D3/D4/U1 | Presidio/NeMo/管理UI等（個別Go） | 意味DLPの完全性保証 |

## 7. 初期ホストの成功基準

- 同じチケット／Projectでもprincipal・tenant・actionによって返却DTOが変わる。未許可フィールドや存在・件数が利用者に露出しない。
- APIの書込みに、readに許されたフィールドを流用しない。変更可能項目は別の許可リスト。
- 原子性のある業務DBで権限とresource versionを検証し、失効後の古い判定で書き込まない。
- 実行結果を監査outboxに記録し、配送が失敗しても再送・照合可能。Retracedが認可PDPの必須依存にならない。
- OSSの障害時に業務の全機能が一律停止しないよう、必須検査がある操作だけを安全に停止させる。非対象機能は別経路。
- 同じ公開契約で第二の業務を実装し、特定ホスト専用のrole名・DB・認証をcoreへ混入させていないことを示す。
