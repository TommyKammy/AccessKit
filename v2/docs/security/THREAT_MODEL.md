# AccessKit v2 Threat Model

[ADR-001 の Option D](../adr/ADR-001-why-accesskit-v2-over-raw-casl.md) に基づき、保護対象と障害時の要件を定義します。表の試験名は検証先を示します。実際の成否は検証記録、追加する試験は[開発計画](../plan/option-d.md)で管理します。T-02 の初回不一致は D04 で解消し、対応する条件式と検証範囲を記録しました。

## 1. 保護対象資産（Assets）

| 資産 | 具体例 | 侵害時の影響 |
|---|---|---|
| **テナント分離された業務レコード** | `tickets`, `ticket_comments` | 他社・他テナントへの情報漏洩（致命的インシデント） |
| **`RESTRICTED` 機密項目** | `internal_note`, 内部コメント, 法務・財務メモ | 権限外社員や AI モデルコンテキストへの機密流出 |
| **構造化・非構造化 PII** | `customer_email`, 自由記述欄内の氏名・電話番号・口座情報 | 個人情報保護法・GDPR 違反、外部 LLM への PII 送信 |
| **認可整合性と書き込み権限** | ステータス・担当者・権限外カラムの更新 | 不正な業務状態改ざん、Mass Assignment による権限乗っ取り |
| **監査証跡の完全性** | PostgreSQL `audit_outbox` | 不正閲覧・改ざんの追跡不能（否認防止の崩壊） |
| **セキュリティ契約メタデータ** | `x-ak` 機密分類、`reasonTag` | 攻撃者・プロンプトインジェクションへの内部構造ヒント提供 |

## 2. 信頼境界（Trust Boundaries）

1. **TB-1: 外部クライアント / LLM → トランスポート Adapter（Hono / MCP）**
   * HTTP ヘッダ・クエリ・JSON ボディ・MCP 引数・Bearer トークンはすべて完全に非信頼として扱う。
   * `channel` はクライアント入力から受け取らず、サーバー側 Adapter が固定注入する。
2. **TB-2: 業務ハンドラ / AI 生成コード → AccessKit パイプライン**
   * アプリ側ハンドラの実装ミス（マスク呼び忘れ・監査書き忘れ・DTO への機密再混入）自体を脅威と見なす。
   * `SealedJsonBytes` と `EnforceResult` で受け渡しを制約する。参照アプリの登録経路、出力 bytes と監査は結合試験でも確認する。
3. **TB-3: AccessKit コア → 外部依存サービス（PostgreSQL / Presidio）**
   * Presidio 停止・遅延・不正レスポンス、および監査 DB 書込障害を前提とし、重要経路では常に Fail-closed（503 / TX ROLLBACK）で閉じる。

4. **TB-4　IdP・ホストの権限情報 → SecurityContext**
   * ホストと IdP が所属・権限・委任の正本と失効反映期限を定める。署名検証、情報の鮮度、処理中の変更への対応を個別に検証する。
5. **TB-5　既存ホスト → Shadow・二重強制・監査配送**
   * 観測中は既存ホストだけが応答・業務更新を決める。比較処理の書込副作用を避け、観測の欠損と評価エラーを区別する。確定した outbox の配送・復旧はホストが担う。

## 3. 脅威マトリクスと検証先

| ID | 脅威（STRIDE） | 想定攻撃・事故シナリオ | AccessKit v2 の構造的緩和策 | 自動検証ゲート |
|---|---|---|---|---|
| **T-01** | テナント越境・IDOR | 他テナント UUID 指定、SQL 結合ミス | `compileAbilitiesToPgWhere` の先頭 `tenant_id` 強制＋インメモリ二重検査＋DB 複合 FK | `sql-compiler.test.ts`, `contract-negative.gate.test.ts` |
| **T-02** | 一覧 API のポリシー二重管理・3VL 抜け | CASL と手書き WHERE 乖離、`NULL` すり抜け | CASL と `WHERE` の論理条件を揃え、対応外は拒否。`NOT COALESCE(..., FALSE)`、`IS DISTINCT FROM` | `row-model.ts`、`property.test.ts`（独立モデル・CASL・実 PG 16） |
| **T-03** | 委任による権限昇格 | AI エージェントが上位ロール主張、壊れた委任ポリシー | `principal ∩ actor` 積集合＋`principalAbility` と `effectiveAbility` の二重評価（AND） | `delegation.test.ts`, `property.test.ts`, [実PGの契約変更試験](../../test/gate/stored-column.gate.test.ts) |
| **T-04** | MCP 経由の過大な取得 | 代理 AI の要求件数が契約上限を超える | 入力検査後に Ticket の取得上限を10件に制限。実結果が上限を超えれば保護層で拒否。機密項目除去・自由記述 DLP を強制 | `mcp-adapter.test.ts`, `contract-negative.gate.test.ts`, `protector.test.ts`, `stored-column.gate.test.ts` |
| **T-05** | Mass Assignment | PATCH へ `tenant_id` や権限外項目を混入 | `derivePatchSchema` (`additionalProperties: false`) 事前 400＋`authorizeWriteFields` 原子 403 | `enforce-write.test.ts`, `contract-negative.gate.test.ts`, [実PGのPATCH試験](../../test/gate/d08.live.test.ts) |
| **T-06** | 保護漏れ・下流機密再混入 | PATCH 戻り値マスク忘れ、ハンドラ後段で機密再付与 | `enforceWrite` で必ず Read 保護通過＋`SealedJsonBytes` 直接送出＋`sealJsonBytes` 非公開化 | `check-boundaries.ts`, `hono-adapter.test.ts`, `d08.live.test.ts` |
| **T-07** | DLP・監査障害時の Fail-open | Presidio 停止・監査 DB エラー時の原文通過・未監査更新 | Presidio 503/Timeout は原文 0 バイトで 503、Write 時は TX 全体 `ROLLBACK` | `presidio.test.ts`, `enforce-write.test.ts`, `pg-outbox.live.test.ts`, [D07の5経路](../../test/gate/d07.live.test.ts), `d08.live.test.ts` |
| **T-08** | 監査欠落・ログ経由 PII 二次漏洩 | deny 試行未記録、OTel/エラー応答への機密流出 | Write の `deny` 監査は `COMMIT` 保持、OTel/エラー応答は非機密タグのみに厳格分離 | `hono-adapter.test.ts`, `mcp-adapter.test.ts`, `pg-outbox.live.test.ts`, D08の確定確認 |
| **T-09** | トークン偽装・チャネル越境 | `HS256`/`none` ダウングレード、HTTP トークンの MCP 流用 | 非対称アルゴリズム限定、`ak_ch` 照合、MCP `requireDelegation: true` | `contract.test.ts`, `hono-adapter.test.ts`, `mcp-adapter.test.ts` |
| **T-10** | サプライチェーン・境界破壊 | install script 実行、Node 固有 API・循環依存混入 | 固定依存と `--ignore-scripts`、AST 境界検査、tarball 導入・型検査、Node とローカル workerd での実行 | `ci.yml`、`check-boundaries.ts`、D02 |
| **T-11** | 判断の陳腐化 | 処理中の所属変更、親行・コメントの並行更新 | 正本と反映期限を合意し、必要な状態を再確認する。確定できない結果は採用しない | D07で受付時を確認。D09の参照構成で確定前と応答引渡し前を照合 |
| **T-12** | 移行判断の誤り | 比較対象のずれ、観測欠損、二重更新 | 同じ状態の比較、ページ全体の差分、評価件数と副作用を検証。二重強制時は両者の許可が必須 | D11の参照検証と[観測欠損の検査](../../test/scripts/shadow-window.test.ts)。実ホストは未観測 |
| **T-13** | 配送中の監査欠落 | 配送停止、再開後の重複・未配送 | ホストが再送、重複処理、未配送の照合と復旧を確認 | [D09で合成受信先と照合](../../test/gate/d09-recovery.live.test.ts)。実配送の運用受入は未実施 |

## 4. 障害時モード（Failure Mode Policy）

| 障害シナリオ | 対象経路 | 挙動 | HTTP / MCP 応答 |
|---|---|---|---|
| **正本での失効・正本停止** | `isCurrent` を設定したHTTP・MCPの受付 | 署名済みjtiを照合。照合中に迎えた満了も拒否 | 失効403、確認例外503、期限切れ401。MCPは対応する公開エラー |
| **Presidio 停止 / 5xx / タイムアウト** | 特権 HTTP（`runDlpOnFreeText: false`） | DLP 呼出0回。他の検査は継続 | 他の条件が成立すれば `200 OK` |
| **Presidio 停止 / 5xx / タイムアウト** | `agent` HTTP / 全 MCP | Fail-closed（Write は `ROLLBACK`） | HTTP `503` / MCP `isError: true` (`DLP_UNAVAILABLE`) |
| **PostgreSQL `audit_outbox` 書込失敗** | 全 Write（許可・項目拒否の両方） | 必ず `ROLLBACK`。項目拒否で監査成功時のみ業務行を変えず deny を確定 | 監査失敗時は HTTP `503` (`AUDIT_UNAVAILABLE`)。拒否監査成功時は `403` |
| **PostgreSQL `audit_outbox` 書込失敗** | Read / List | 既定は Fail-closed（`readAuditMode: 'best_effort'` 選択可） | HTTP `503`（既定） |
| **CASL 内の未対応 SQL 演算子** | List / MCP 検索 | Fail-closed（SQL 実行前に拒否） | HTTP `403` (`AUTHZ_DENIED`) |
| **Shadow Mode 側の例外・タイムアウト** | 既存ホスト並行稼働時 | 既存応答を維持。評価失敗・期限超過・検査失敗・記録失敗を区別し、遅着結果を除外 | 既存ホスト応答をそのまま返却 |

## 5. ホスト・インフラ側の責務と対象外

T-07〜09・T-11〜13の参照試験では [D03の受入条件](../plan/d03-host-contract.md) を使う。実ホストの失効反映期限、配送復旧、対象言語、観測範囲は別途確定する。

* Presidioの起動・再起動時の受付制御。参照環境の準備確認は各1ワーカーで合成文中のメールアドレスと電話番号の検出・匿名化を確認する。片方の検出漏れ、範囲の不一致、部分的な匿名化では準備完了にしない。複数ワーカーの全数確認や通信の遮断はホスト側で行う。準備完了後もDLP必須の要求で処理が失敗した場合は保護対象を返さず503とする。
* OIDC IdP の認証・鍵管理・短寿命 JWT 発行と即時失効基盤
* TLS 終端・WAF・DDoS 防御・レート制限
* NLP ベース PII 検出の 100% 精度保証（厳格な機密は必ず構造化 `PII` / `RESTRICTED` で契約定義する）
* `audit_outbox`（`dispatched_at IS NULL`）から外部 SIEM / WORM ストレージへの配送ワーカー運用
* PostgreSQL 自体の保存時暗号化・接続 TLS・最小権限 DB ロール管理
