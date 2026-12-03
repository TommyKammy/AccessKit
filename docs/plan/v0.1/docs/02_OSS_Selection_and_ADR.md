# 02 | OSS採用計画・ADR

## 1. 採用方針

既存OSSの価値は、実装と上流の修正・テストをそのまま利用できることにある。Fork・ソースコピーでゼロ依存に見せることはしない。公開APIによる統合を優先し、上流更新を受けられる境界を設ける。以下は候補の採用段階と採用条件であり、全てが既に結合検証されたことを意味しない。具体的なバージョンはG0で固定する。

| 領域 | 候補／ライセンス（上流） | 判断 | G0/当該Phaseの採用条件 |
|---|---|---|---|
| AuthZ | @casl/ability / MIT | 標準候補、A1 | 実体subjectの型識別、条件matcher、field check、allow-only、エラーの閉鎖性、依存・ESM確認 |
| AuthZ代替 | Node-Casbin / Apache-2.0 | 保留 | domain RBAC・階層が必須となりCASLで不足する場合。同じ契約fixtureで評価 |
| AuthZ代替 | Cedar / Apache-2.0 | 保留 | 型付きポリシー分析やWASMが必要。実行環境・意味論確認 |
| 一覧認可 | @casl/prisma, @casl/mongoose / MIT | 使用するORMに限定 | 単体と集合認可の同値性。NULL、deny、field条件、scope。I1はORM導入を強制しない |
| 一覧・高度認可 | Cerbos PDP / Apache-2.0 | 将来Provider | PlanResourcesを必要とする場合。外部PDP障害・データ転送・policy正本の一本化 |
| ReBAC | OpenFGA / Apache-2.0 | 将来Provider | 関係モデルが必須の場合。tupleの正本、失効、整合性、ListObjectsの検証 |
| Validation | Ajv / MIT | A1の第一候補 | 信頼済み固定Schemaをbuild時compile。生成物のhelper importと配布・Workers適性を確認 |
| Validation代替 | Valibot / MIT | 保留 | Ajv生成物が不適合なら比較。Schemaとruntimeの二重正本を避ける |
| JSON Redaction | @pinojs/redact / MIT | D1条件付き採用 | 選択的clone、配列、remove、serializer、非変更参照共有の確認。許可リストの代替にしない |
| JWT/JWKS | jose / MIT | G1 | issuer/audience/alg固定、exp/nbf、鍵ローテーション、キャッシュとネットワーク制限 |
| OAuth | oauth4webapi / MIT | G1以降、必要時 | 既存IdP SDKが足りない場合のみ。プロトコル自作なし |
| HTTP | Hono / MIT | G1 | Web標準の限定API。Node用adapterも別途SBOM。汎用proxyとはしない |
| 定型PII | libphonenumber-js / MIT | D2任意 | 日本語・国別の精度、メタデータ容量、依存、誤検出評価 |
| 秘密情報 | Secretlint / MIT | D2 PoC | coreと選択rulesだけ。CLI/ファイル走査依存、出力漏えい、time budget、Node境界を調査 |
| PII | Data Privacy Stack Presidio / MIT | D3 | HTTP外部Detector。モデル・追加辞書・コンテナのライセンスは別途確認、日本語精度 |
| AI保護 | NeMo Guardrails / Apache-2.0 | D4 | 外部サービス。モデルライセンス・送信先・telemetry・Apple Silicon互換性確認 |
| 監査 | Retraced / Apache-2.0 | I1外部連携 | 既存業務ホストでの運用を参考に、APIとバージョン、重複・閲覧scope・保守状態を確認 |
| 開発試験 | fast-check / MIT | devのみ | 固定fixture＋性質検証＋非同期schedule。seed・縮小例を再現 |
| 開発試験 | Vitest、TypeScript、esbuild、Playwright（UI時） | devのみ | G0でsupported versionを選び、実配布物を検査 |
| 非採用 | LLM Guard、任意regex実行、独自JWT実装 | No-Go初期 | 保守終了リスク／不要な実装責任。代替評価はADR |

公式ソースは10_OSS_Sources.md。上流LICENSEだけで依存やモデル全体が同一条件とは限らない。製品ライセンスはMITを推奨するが、公開前にNOTICE、著作権表示、Apache依存の条件、モデル／データセット、パッケージ名の衝突を確認する。

## 2. G0の短い比較実証

1. 同一のfixtures/authorization-cases.json（catalog.example.jsonと併用）とpolicy-invalid-cases.jsonをCASL Providerと独立期待値で照合。通常許可だけをCASLへ渡すこと、mandatory denyは別判定、対象実体の属性が必要であることを実証。
   - **CASLの責務評価（ADR-017）**: 本設計では候補抽出・属性検証・deny分離・field和集合・一覧planをAccessKitが担い、CASLに残るのはflat scalarへの3演算の照合である。テスト用の参照matcher（仕様から書いた数十行の実装、製品に含めない）とCASL providerで全fixtureとproperty testの差分を取り、CASLを使う利点（上流の修正・型・将来の`accessibleBy`等）と費用（bundle、mongo-query意味論との差、変換層の複雑さ）を記録する。結論はProvider採用継続／Provider保留のどちらでもよいが、認可エンジンの自作へ自動で切り替えない（PO判断）。
2. 同じテナント境界で、ロールを複数持つ場合、owner条件、無権限、異テナント、field別判定、未対応条件を比較。Node-Casbinは代替候補として必要最小限比較（意味論の違いを隠さない）。
3. Ajvの信頼済みSchemaを事前生成、strict設定、動的codegenなしのconsumerをテスト。policy/catalog schemaはdraft 2020-12のため既定のdraft-07クラスではなく`ajv/dist/2020`を使う。`maxLength`はcode point数であり、UTF-8 byte上限はsemantic validationで検査する。runtime helperとbundleに含まれる上流コードを列挙。Schema外のsemantic validationは独立。
4. @pinojs/redactは許可リスト投影後のみ使用。出力の型・参照共有・ネスト配列の削除意味論とエラーを確認。初期の固定フィールドで単純なマスクの方が小さく安全なら、mask adapterを導入延期してもよい。
5. 実配布物でcore単独の外部依存ゼロ、CASL構成の直接・間接依存数、gzip、cold/warm評価、誤許可0を計測。

G0 Go条件: 期待値全件一致（authorization-cases、policy-invalid-cases）、未対応機能をエラーにできる、公開APIで実現、重大な未修正advisoryなし（例外はPO承認）、lockfile・ライセンス・依存一覧・再現手順が記録済み、CASL責務評価の記録とADR-012〜018の採否。CASL不適合時はCasbin/Cedar/Cerbosの候補に戻り、認可エンジンの自作を自動決定しない。

## 3. ADR一覧（提案、G0でAcceptedへ）

| ID | 決定 | 代替・却下理由 | 状態 |
|---|---|---|---|
| ADR-001 | CASLを無改造Providerで採用 | Forkは追随負荷、完全自作は正しさの責任増加 | proposed |
| ADR-002 | 純粋coreとadapter分離 | すべての依存を同梱すると用途別導入不可 | proposed |
| ADR-003 | mandatory deny独立、通常はallow-only | CASLの順序依存を全体の強制禁止と混同しない | proposed |
| ADR-004 | 固定Schema＋事前生成Ajv | 未信頼Schemaの動的compileは禁止。Valibotは代替 | proposed |
| ADR-005 | 許可リスト投影→任意redact→封印 | deny-listだけでは未知フィールドの漏えい | proposed |
| ADR-006 | Hostの権限版・業務DBを正本 | 独立PDPキャッシュだけでは失効・commitを保証不可 | proposed |
| ADR-007 | I1の一覧は参照DBの制限されたquery plan | 任意SQL・SQL文字列連結・巨大結果後フィルタは禁止 | proposed |
| ADR-008 | 外部Detectorは非同期port・明示budget | heavy NLPの必須依存化、無制限retryは避ける | proposed |
| ADR-009 | Headless Facade、Onyx公開コーパス隔離 | 一般proxyや出力DLPだけではRAG文書認可を保証不可 | proposed |
| ADR-010 | Host outbox→Retraced | AccessKitに監査DBとViewerを重複実装しない | proposed |
| ADR-011 | バージョン固定・実tarball consumer | workspace sourceでのみ成功する検証を避ける | proposed |
| ADR-012 | ホストcatalogを独立した契約・fixtureにする | 散文だけでは独立期待値を再現できない | draft（docs/adr） |
| ADR-013 | 判定優先順位と未登録入力の扱いを固定 | 未定義だとreasonCodeが実装依存、未登録roleでの全面error事故 | draft（docs/adr） |
| ADR-014 | ruleに`principalKinds`、principal IDは種別横断で一意 | role名の分離だけでは`eqPrincipalId`の衝突を防げない | draft（docs/adr） |
| ADR-015 | compilePolicyとauthorizeを分離 | 毎回のpolicy検証・変換ではhot path目標と両立しない | draft（docs/adr） |
| ADR-016 | tenant policy epoch + principal epochの二層 | テナント単位epochは無関係な失効を多発させる | draft（docs/adr） |
| ADR-017 | CASLの責務を明示し参照matcherで差分試験 | 責務が薄いまま暗黙に依存すると費用対効果を判断できない | draft（docs/adr） |
| ADR-018 | 運用指標portを設ける | fail closedの全面拒否に気付けない | draft（docs/adr） |

ADRテンプレート: context / decision / alternatives / security invariants / compatibility / verification evidence / rollback / owner / date / status。重要な認可意味論変更はsemanticsVersion変更とmigrationを要求する。
