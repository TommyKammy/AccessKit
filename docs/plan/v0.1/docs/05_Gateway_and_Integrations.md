# 05 | Gateway・外部OSS・既存自作システムとの接続

## 1. Gatewayは限定APIのFacade（G1）

Honoの固定routeとmiddlewareを利用。既存OSSを任意URLで透過中継する仕組みは作らない。サービスごとの操作catalog・DTO・必要権限・許可されたupstream endpointを管理者が登録する。各routeは認証、resource/action認可、入力Schema/DLP、upstream呼出し、出力Schema/投影/DLP、最終epoch検査を必須とする。デフォルトdeny、未登録route/methodは404/405。ヘッダー・ステータス・メタデータもallow-list、レスポンス全体をバッファ検査し、Content-Lengthを再計算。gzipなどcontent encodingは初期identity限定（upstreamクライアントの自動展開も実際のbytes上限に含める）、未知形式はreject。

### 認証（jose）

- 信頼できるissuer、audience、許可alg（IdPの設定に合わせた固定リスト）、JWKS URLを管理者設定に固定。JWT内URL・HTTPヘッダーで鍵の取得先を決めない。署名、iss、aud、exp必須、nbf、sub、token用途（access token profile）を検査。ID tokenをAPI access tokenとして扱わない。複数issuerなら明示したprofileに照合。
- JWKS fetchは許可先に固定、deadline、サイズ、redirect禁止、鍵キャッシュと失効対応を実測。鍵更新失敗時の既存鍵利用期限を定義し、不明な鍵を許可しない。未検証のdecodeは信頼しない。joseの公開APIを利用。
- subject→ホスト主体への解決後、disabled・所属・権限epochを確認。JWT claimだけでrole/tenantを確定しない。外部IdPとの同期遅延・token失効確認（必要時introspection）は運用要件として明示。
- 初期APIはserver-to-serverのBearer。Cookieベースのブラウザ入口を追加する場合はOrigin/CSRF/SameSite/CORS/セッション再認可を別試験。CORSは認可ではない。トークンやupstream credentialはSecret Manager等、ブラウザへ返さない。

### HTTP / transport

requestとresponseは実chunk byte、最大chunk処理数、deadline、同時数で制限。TextDecoder fatal UTF-8、上限超過時reader cancel、timeout/abort/error後の解放を保証。Content-Typeは登録値のみ、strict JSON parse、重複キーは境界で拒否する方針。G1で対応parserを採用・固定し、実wire試験を通す。重複キーを拒否できない場合は対象routeを未対応とし、曖昧な入力を通さない。外部のURL、redirect、proxy設定、Hostヘッダーを利用者に委ねない。DNS/ネットワーク出口は許可リスト、loopback/metadata/private宛の誤接続防止は配置要件（明示的な内部service接続のみ許可）。mTLS、rate limiting、Ingress、TLS終端は既存基盤を利用し自作しない。複数ホストのネットワーク分離はSDKだけでは保証不可。

## 2. Prood / 参照ホスト（I1）

現行Proodの workspace/project membershipと実効role、Better Auth port、Retraced outboxの設計を参考とする。既存Proodへの変更はこのパックでは行っていない。実際の導入前に最新HEADと関連経路を棚卸しし、既存認可をshadow評価で比較する。

| 参照操作 | 強制する認可 | 保存・監査 |
|---|---|---|
| GET /projects/:id | tenant membership, project role/visibility | 許可済みfield DTO、必要なread evidence |
| GET /projects | tenant filter + policy plan before LIMIT | opaque cursor、未許可件数なし |
| PATCH /projects/:id | action update、field allow-list、expected version | 業務更新・operation receipt・outbox同時commit |
| revoke membership | 管理専用host command | epoch bump、監査、旧cursor/response無効 |

最初の合成fixtureはTicketモデル（policy.example.json）。ProodのWorkspace/Projectモデルは別fixtureに追加する。I1の評価は現行Proodの完全な権限モデル移植を意味しない。移行時のshadow比較では、両エンジンがallowの場合だけallowとする（AND合成）。新エンジンがallowでも既存がdenyなら拒否し、既存がallowでも新エンジンがdeny/errorなら拒否する。差異は記録してレビューする。両者の結果をORしない。現行認可を無断置換しない。

## 3. Retraced（I1）

認可PDPはRetracedへ直接通信しない。`DecisionEvidence`を返し、ホストが実操作結果と結び付けてaudit eventを作る。Prood ADR-0003で採用した不変scope・outbox・再送の考え方を参考にする。Retraced v1.13.1は既存Proodの参照版であり、本製品の固定版は結合試験後に決定。I1の完了条件はhost outboxと監査port・Retraced adapterのmock契約まで（I1-07）。Docker上の実Retraced結合はI1-09として分け、未実施ならI1はConditional Go（08 §4）。上流の保守状況（release頻度、advisory対応、メンテナ体制）はG0-02で確認し、懸念があれば監査portの別adapterを候補にする。

| 証跡 | 内容 |
|---|---|
| decision | subject opaque ID、tenant、resource type/id（許可された監査scopeのみ）、action、policy ref、outcome、reason code |
| operation | operationId、decisionId、commit/denied/failed/unknown、resource version、時刻 |
| protection | detector id/version、分類・件数（必要な場合のみ）、block/redact/allow、policy ref |
| delivery | eventId、attempt、nextRetry、terminal error分類 |

body原文、検出断片、token、パスワード、raw stack、権限外の引用情報は送らない。scopeは作成時に不変に固定（対象削除や移動でも過去の監査scopeが広がらない）。write成功は業務更新とoutboxの同時commit。read/denyの記録要件はホストのpolicyで区別し、監査必須操作で記録できない場合は返却前に停止。監査配送はat-least-once、eventIdを不変にし受信側の重複処理を実測。外部exactly-onceは保証しない。未知結果は照合、非再試行失敗はdead letter + 運用通知。監査障害時に業務更新を既にcommitした事実は変更しない。ViewerToken等の閲覧scopeをホストで検証し、監査閲覧自体に認可を適用する。監査保存の長期完全性、WORM、バックアップ、法令適合は別途要件。

## 4. Onyx CE / ITSM AI一次回答（I2）

CEの権限同期・グループ制御には制約がある。CEの公開APIを正規に使用し、EEコードを利用しない。サービス用認証方式はバージョン・EditionによるためG1/I2前のGo条件とする。CEで安定した無人認証ができない場合はI2をNo-Go、公式に利用可能な方式／有償版／別RAGを評価する。

**対象は全社員向けに公開承認済みのKB専用インスタンス（または同等の検証済み隔離）だけ。** 一般向けFAQと管理者限定情報を同一検索範囲に投入し、出力DLPだけでフィルタする構成は禁止。企業・テナントで公開範囲が異なる場合は対応する隔離境界を用意する。コネクター、DB、index、cache、session、LLM送信先、認証情報、管理planeを分離・制限。Onyx直接UI/APIは通常利用者からアクセス不能。Document Set/プロンプトだけをACLとして扱わない。

```mermaid
sequenceDiagram
 participant T as ITSM Host
 participant L as L1 Gateway
 participant A as AccessKit
 participant O as Onyx public corpus
 T->>L: Ticket event / fixed ticket revision
 L->>A: authorize service + requester context
 A-->>L: permitted profile or deny
 L->>A: inspect approved input copy
 A-->>L: sealed input or block
 L->>O: restricted non-stream request
 O-->>L: answer and citations
 L->>A: validate, project, inspect output
 A-->>L: sealed response or block
 L->>T: proposed reply + stable operationId
 T->>T: recheck authorization, ticket revision, dedup, commit
```

L1 GatewayはAI回答品質・重大障害判定・引用の妥当性・人への移管を担当。AccessKitはアクセス、データ保護、許可接続先、証跡。チケットはホストが所有し、回答生成完了＝解決済みではない。重大インシデントはOnyx呼出しより前に人間へ移管。入力は利用者への説明に必要な最小限の文章、パスワード等を検出した場合は遮断（または意味が変わらない承認済みマスキング）。OnyxのAction、MCP、web search、sandbox等、不要な機能は無効/使用不可を確認。出力は非stream、answer/citationsの登録済み形だけ。引用元のID・リンク・タイトル・抜粋にも認可とDLP、URLは信頼されたKBリンクに限定。原文のlog/cache禁止または明確な保持管理。セッションは初期は単発、必要ならtenant+ticket+viewer/access epochへ束縛。失効時に再利用しない。外部LLMが受け取るコーパスと入力は別途承認する。

回答の送信はhost operationId（ticketId、ticket revision、response purposeを含むサーバー生成識別）で冪等。失敗・timeout・旧revisionは未投稿または結果不明として照合。Onyx停止時は通常チケット受付継続、未検査回答を投稿せず人間へ移管。TimelineKitはhostが確定した返信を表示。Draflowは通常の業務処理・エスカレーションで使用、最終認可はhost。I2で実機のCE認証・API schema・対応モデル・検索隔離を検証できなければmock統合だけを完了とし、実Onyx連携を合格にしない。

## 5. 第二の利用者と将来の連携

人事システム：給与・評価・医療情報は独立フィールドcatalog、用途と対象者の関係、DB側取得制御。分析・SQLツール：SQLの任意query/aggregateは別のquery policyが必要、出力マスクのみで守れない。AIアプリ基盤：モデル利用、Tool action、サービス主体を制御。Files：ファイル本文、検索メタデータ、署名URLに同じ認可。いずれも未実装の機能を保証しない。管理UIはU1でPAPをhostに委ね、読取専用Simulatorとdraft/publish認可を分離する。
