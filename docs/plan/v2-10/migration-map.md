# V2-10　パッケージと参照実装の移植対応表

[ADR-065](../../adr/ADR-065-unified-architecture.md) の付属資料。2026-12-21にPOが提案どおり採択した。起点は [PR #105](https://github.com/TommyKammy/AccessKit/pull/105) の `e35bfe8` とADR-064採択記録。表の「維持」「移植」「廃止」「保留」は移行方針を示す。[V2-14で定義用のcontractを移植](../v2-14/contract.md)し、[独立した期待表と照合した](../../measurements/V2-14-contract.md)。[V2-15で認可を統合](../v2-15/authorization.md)し、[実体評価と一覧SQLを独立モデルに照合した](../../measurements/V2-15-authorization.md)。[V2-22の照合結果](../v2-22/guarantees.md)の時点で移植元の削除を保留し、[V2-26](../../measurements/V2-26-cleanup.md)で撤去した。既存試験は移植元の証拠であり、統合後の合格件数に算入しない。

## 1. ルートの責務と許可する依存

先頭列は `packages/` 以下の候補名。依存欄は呼出側から直接参照できる製品パッケージの上限を示す。型だけの依存も含む。外部欄は直接の外部依存またはpeerで、開発専用の依存を含まない。[ADR-070](../../adr/ADR-070-private-route-registration.md)を反映した13単位は各manifestと[境界検査](../../../scripts/check-boundaries.mjs)を基にした。試験名は各パッケージの `test/` からの相対名。受入IDは[凍結した一覧](../v0.1/planning/acceptance-matrix.csv)の関連項目。

| 候補 | 製品内の直接依存 | 外部 | 方針・保証 | 試験例と受入ID |
|---|---|---|---|---|
| core | — | — | 維持。判定・計画・条件属性の正本。時刻・I/O・provider実装から独立 | authorize.test.mjs、plan.test.mjs、A01〜12、Q03 |
| provider-casl | core | @casl/ability | 維持。条件照合を担当し、mandatory denyとgrant結合はcoreに残す | casl-semantics.test.mjs、authorize-casl.test.mjs、A04〜07 |
| contract | — | @sinclair/typebox | V2-14で新設。定義・生成用。登録時に分類と構造を検査し、内部索引と公開Schemaを分離 | 第2節の契約試験を移植。D01〜04、Q03 |
| protector-json | core | — | 拡張。実体と判定の束縛、許可リスト投影、構造化マスク、書込検証、封印を一元化 | project.test.mjs、draft.test.mjs、protect.test.mjs、write.test.mjs、D01〜04 |
| dlp | — | — | 維持。検査器の契約、予算、検出ゼロとエラーの区別 | profile.test.mjs、scan.test.mjs、L01〜05 |
| dlp-detectors | dlp | libphonenumber-js | 維持。固定検査とUnicode位置の検証 | detectors.test.mjs、L02〜03 |
| dlp-secretlint | dlp | @secretlint/core | [ADR-071](../../adr/ADR-071-preview-export-boundaries.md)で位置検査を内部化。Node固有の依存をこのadapterに隔離 | secretlint.test.mjs、L01〜04、Q03 |
| dlp-presidio | dlp | — | 条件付き新設。V2-17時点で配布は未承認。[検証専用の実装](../../../examples/reference-host/test/presidio-detector.mjs)で注入されたfetchを使う | 第2節のPresidio試験を移植。X01、L01〜05 |
| enforcement | core, protector-json, dlp | — | 拡張。判定・保護・検査・最終確認を制御。DB接続や検査器の実装を持たない | read.test.mjs、list.test.mjs、write.test.mjs、lifecycle.test.mjs、E01〜05 |
| identity-jose | — | jose | 維持。固定profile、非対称署名、鍵の更新、資格の確認。所属・roleはホストが確定 | verify.test.mjs、jwks.test.mjs、G01〜02 |
| gateway | identity-jose、サブパス用のcore, enforcement, protector-json | hono | 本体はBearer、登録経路、入出力上限、接続終了、期限を担当。`gateway/facade` が認可・保護の段を合成する。identity-joseとprotector-jsonは型のみ。経路登録は非公開 | bearer.test.mjs、gateway.test.mjs、upstream.test.mjs、facade-read.test.mjs、facade-write.test.mjs、G03〜06、I10 |
| plan-kysely | core | kysely | 維持。SQL変換、RLS確認、一覧、継続条件。DBドライバはホストが選ぶ | equivalence.pg.mjs、rls.pg.mjs、list.pg.mjs、ticket-http.pg.mjs、I01〜04、I10 |
| audit | — | — | 維持。イベント検証、送信先の契約。個別の配送先を必須にしない。Retracedは試験専用 | event.test.mjs、retraced.test.mjs、I06、I09 |
| audit-kysely | audit | kysely | 維持。ホストの取引でのPG outbox記録と配送処理。決定監査とは別に扱う | outbox.test.mjs、plan-kysely側のoutbox.pg.mjs、I06〜07 |

Kyselyはホストのpeerを使う。型のみの `core` 参照や `dlp` 参照を実行依存に昇格させない。既存の [配布検査](../../../scripts/package-check.mjs) と境界検査の両方で、許可先、型と実行時の違い、サブパス、循環、実際のbundleを照合する。表の全行を公開許可リストに転記しない。経路登録用の `gateway/route` は廃止した。

## 2. 旧v2の5パッケージの移植方針（当時）

試験名は `v2/packages/<元>/test/` にあったファイル。移植する期待値は元の実装から生成しない。保留機能の試験は再現可能な履歴に残し、初回版の保証に加えない。

| 元 | 採用先・時期 | 終了・保留するもの | 引き継ぐ試験と追加条件 |
|---|---|---|---|
| contract | V2-14で定義、分類索引、公開Schema生成をcontractへ。署名検証はidentity-jose、凍結した要求文脈はGatewayとホストへ | JWTから権限を組み立てる経路と二重のJWKS処理を廃止。旧一覧の終端nullや旧PATCH形式を自動継承しない | contract.test.ts。未分類・深さ超過を登録時に拒否し、公開Schemaへのメタ混入0件。Ticketの更新対象と終端形式はADR-063に照合 |
| authz-casl | V2-15で行・項目判定と一覧の候補選択をcoreに集約。条件照合はprovider-casl、実PGとの照合はplan-kysely | 二つ目の能力評価器・SQLコンパイラを廃止。代理はV2-13で隔離 | provider.test.ts、sql-compiler.test.ts、property.test.ts。NULLと否定、項目拒否、未対応条件、テナント境界を独立モデル・行判定・実PGで照合。delegation.test.tsは再開用 |
| protect | V2-16で[封印をprotector-jsonに集約](../../measurements/V2-16-protection.md)。[生成契約を使う構造化投影・部分マスク](../v2-16/protection.md)を移植。V2-17で[Presidio検証をルートへ移植](../../measurements/V2-17-dlp.md)。配布には個別承認 | 独自の認可指示型への依存、二重の直列化、配布物の `./testing` を廃止 | masks.test.ts、protector.test.ts、presidio.test.ts、presidio.live.test.ts。要素単位の拒否、空配列、未知キー、改変、必須検査失敗時の原文0バイトを確認 |
| enforce | [V2-18](../v2-18/enforcement.md)でHTTPをgateway・facade、取引内の応答準備をenforcementに集約。[ADR-070](../../adr/ADR-070-private-route-registration.md)によりHTTPを1単位に統合。[V2-19](../v2-19/db-and-audit.md)で取引をホスト、成功監査をaudit・audit-kyselyに集約。配送の再開も実DBで検証 | 独自Hono入口、別取引、二重配送を廃止。ShadowとOTelの接続はホスト側に限定 | enforce-read-list.test.ts、enforce-write.test.ts、hono-adapter.test.ts、pg-outbox.live.test.ts、shadow.test.ts。拒否監査、取消、失効、再送の件数と非機密指標を確認 |
| adapter-mcp | V2-13で設計と合成試験を保留資料に分離 | 初回のexports、実行依存、サンプルの入口から除外。代理入力を本人HTTPとして受けない | mcp-adapter.test.tsとdelegation.test.ts。再開にはADR-036の決定、チャネル固定、本人と代理の権限の積、空権限・多段委任拒否、実JSON-RPCの再検証が必要 |

## 3. 製品外の資産の移設方針（当時）

| 移設前の配置 | 移設先と削除条件 |
|---|---|
| `examples/reference-host/`、`docs/plan/v2-05/` | [V2-20](../../../examples/reference-host/README.md)で本人HTTPのpolicyとcatalogを例の設定に移し、設計文書から参照する。試験用期待値は独立に維持。旧セッション経路は同じ操作の置換確認後に閉じる。PAPなど対象外の経路を一括削除しない |
| `integration/ticket/` | 汎用生成はcontract、Ticket固有の生成・PGホスト・DDL・監査配送は参照例へ移設。[実tarballとPGで検証済み](../../measurements/V2-20-ticket-host.md)。[V2-23](../v2-23/migration.md)で共通更新試験と検証用スクリプトを `test/integration/` に移設。旧CI用の入口はV2-26の撤去まで維持した |
| `comparison/v2-04/`、`v2/examples/` | 19件の比較結果と意図した10件の差を保持。統合契約の期待表を `test/contracts/` に残す。[V2-21](../v2-21/project.md)でProjectを第2資源に採用。旧D10の管理者の原文開示・機密項目更新はADR-069に沿って対象外とした。CASL基準と正式測定器は製品外で再現できるようにしてから、比較専用入口とMVPを廃止 |
| `v2/test/gate/`、`v2/db/`、Compose・試験用スクリプト | `test/gate/` と `test/integration/` へ。分類変更の伝播、既存列の取得、固定ケースと生成2,000件以上、監査障害、起動5条件を適用経路別に照合。使い捨てDBの識別・隔離とローカルPresidioを維持する |
| `v2/scripts/`、`v2/test/scripts/`、`v2/test/consumer/` | 候補識別、集計、依存境界、実tarball検証をルートのscriptsと試験に移す。旧判定を再現する測定器・lockは履歴で識別可能にする。別のconsumer lockは再審査後に置換。Nodeとworkerdを対象別に検証 |
| 両workspaceの設定と `.github/workflows/` | ルートの製品workspace・lock・TypeScript設定に集約。既存CI、v2 CI、Ticket比較の各検査を対応付け、必要な検査が移植先で作動してから旧ジョブを消す。環境ごとのジョブ分割は維持可能 |
| `v2/docs/`、README、作業規約 | 現行手順と不変条件はルートへ。旧ADR・測定・レビューは版と出典を保ち、同番号のルートADRと混同しないよう保存する。[V2-27](../../history/README.md)で旧結果のリンクと凍結パックのmanifestを照合 |

## 4. V2-22からV2-26の削除判定

各移植作業でこの表に対応する実装先、試験ファイル、候補SHA、合否・省略、未解決差と撤回結果を記録する。[初回リリース計画](../first-release.md)に沿い、移植元と移植先を別々に検証する。V2-22で[既知の差と残る責務](../v2-22/guarantees.md)を整理した。[旧配置の退避試験](../../measurements/V2-22-guarantees.md)では共通更新試験の直接参照が残った。[V2-23の退避試験](../../measurements/V2-23-migration.md)で直接参照の解消を確認した。[V2-24](../v2-24/workspace.md)で依存境界・ビルド・製品lockを集約し、[実tarballの3構成を再審査](../../measurements/V2-24-workspace.md)した。V2-25のCI置換とV2-26の撤回試験を経て旧構成を削除した。

件数と挙動の両方を照合する。統合後に同じ権限上限・失効・監査を守り、意図的に変更した挙動は[採択済みの契約](../v2-05/ticket-contract.md)に一致することを示す。未移植の必須試験、旧経路への実行依存、未解決の差、撤回不能があれば削除を保留する。対象外の保留理由は欠落した試験の代用にしない。

[V2-26の確認結果](../../measurements/V2-26-cleanup.md)にGitHubでの置換確認、固定履歴との差、M1〜M7の引継ぎ、撤回と削除後の試験を記録した。
