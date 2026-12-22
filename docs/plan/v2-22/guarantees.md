# V2-22　初回版で引き継ぐ保証と削除条件

[現行の試験手順](../../README.md) · [V2-26 の撤去判定](../../measurements/V2-26-cleanup.md) · [旧資料の照合](../../history/README.md)。下表の保留・未移植は各記録時点の状態を表す。

2026-12-21 JST、候補 `78298f4`。[ADR-064](../../adr/ADR-064-first-release-policy.md)と[移植対応表](../v2-10/migration-map.md)に基づき、[移植元・移植先の実行記録](../../measurements/V2-22-guarantees.md)を次の表に対応付けた。**比較19件の差10件はすべて採択済みの仕様で説明できた。旧資産の削除は全行で保留する。** この時点で更新試験は旧配置の共通ファイルを必要とした。第4節に当時の再判定条件を示す。

**V2-23追記**　[移植先と再現手順](../v2-23/migration.md)にV07・12・13・15〜17の対応を追加した。[退避して再実行](../../measurements/V2-23-migration.md)し、共通更新試験の直接参照の解消を確認した。下表の件数と保留事項はV2-22時点の記録。移設したリンクは現在の配置を指す。

## 1. 凍結版の受入項目

[受入表](../v0.1/planning/acceptance-matrix.csv)の51行を掲載し、[不変条件の索引](../v0.1/docs/12_Security_Invariants.md)の対応をそのまま逆引きした。**INV-01〜19** が初回対象。INV-20はI2保留の追跡用。横線は索引からの直接指定なし、または未実装を表す。凍結版のstatusは変更しない。

証拠欄は実行記録の識別子。U 通常、P 実PG、K 実tarball、L 実Presidio、W Ticket結合、C 旧比較、B 標準予算、F 固定検査器の評価、S SBOM。**H は過去の記録のみ、X は対象外の部分**を示す。複数の印がある行の範囲は右端で区別する。リンクは実装と照合に使う代表試験。ファイル全体の合格を、未実施の外部受入や公開判定に拡張しない。

| 受入 | INV | 実装 | 試験・利用側 | 証拠 | 維持する挙動・制限 |
|---|---|---|---|---|---|
| Q01 | — | [scripts/sbom](../../../scripts/sbom.mjs) | [sbom](../../../test/scripts/sbom.test.mjs) | U S | 固定lockと依存辺を再生成。ライセンス・advisory・利用側lockはV2-24とREL-06で再審査 |
| Q02 | — | [provider-casl/provider](../../../packages/provider-casl/src/provider.ts)<br>[scripts/build-validators](../../../scripts/build-validators.mjs) | [provider-casl/casl-semantics](../../../packages/provider-casl/test/casl-semantics.test.mjs)<br>[validators](../../../test/scripts/validators.test.mjs) | U B H | 独立fixtureと生成物を照合。Ajv・redact採否と初期環境はG0の記録を保存 |
| A01 | INV-01 | [core/authorize](../../../packages/core/src/authorize.ts) | [core/authorize](../../../packages/core/test/authorize.test.mjs)<br>[v2-15-authorization](../../../test/contracts/v2-15-authorization.test.mjs) | U | 許可なし、provider不在・失敗で許可しない |
| A02 | INV-02 | [core/principal](../../../packages/core/src/principal.ts) | [core/authorize](../../../packages/core/test/authorize.test.mjs)<br>[plan-kysely/rls.pg](../../../packages/plan-kysely/test/rls.pg.mjs) | U P | 管理者を含めtenant不一致を拒否 |
| A03 | — | [core/principal](../../../packages/core/src/principal.ts) | [v2-15-authorization](../../../test/contracts/v2-15-authorization.test.mjs)<br>[core/plan](../../../packages/core/test/plan.test.mjs) | U | 本人・所属・権限版が無効なら照合前に停止 |
| A04 | INV-03 | [core/candidates](../../../packages/core/src/candidates.ts)<br>[core/authorize](../../../packages/core/src/authorize.ts) | [v2-15-authorization](../../../test/contracts/v2-15-authorization.test.mjs)<br>[authorize.property](../../../test/property/authorize.property.test.mjs) | U | 一致する必須拒否をgrantの順序に依存させない |
| A05 | INV-08 | [core/authorize](../../../packages/core/src/authorize.ts) | [core/authorize](../../../packages/core/test/authorize.test.mjs)<br>[core/fields-evidence](../../../packages/core/test/fields-evidence.test.mjs) | U | 一致した複数grantの和を操作上限と禁止項目で制限 |
| A06 | INV-04 | [provider-casl/provider](../../../packages/provider-casl/src/provider.ts) | [provider-casl/authorize-casl](../../../packages/provider-casl/test/authorize-casl.test.mjs)<br>[host/ticket-detail](../../../examples/reference-host/test/ticket-detail.test.mjs) | U | 実体の所有と担当を分け、型だけで確定しない |
| A07 | INV-05 | [core/candidates](../../../packages/core/src/candidates.ts)<br>[provider-casl/provider](../../../packages/provider-casl/src/provider.ts) | [provider-casl/casl-semantics](../../../packages/provider-casl/test/casl-semantics.test.mjs)<br>[core/authorize](../../../packages/core/test/authorize.test.mjs) | U | 候補全体の必須属性、型とin・eqの意味を確認 |
| A08 | — | [core/schema-runtime](../../../packages/core/src/schema-runtime.ts) | [core/compile-policy](../../../packages/core/test/compile-policy.test.mjs)<br>[validators](../../../test/scripts/validators.test.mjs) | U | Schemaで上限、未知要素と予約キーを拒否 |
| A09 | INV-07 INV-18 | [core/compile](../../../packages/core/src/compile.ts) | [core/compile-policy](../../../packages/core/test/compile-policy.test.mjs) | U | 未登録・重複・型・版・サイズを検査し部分有効化なし |
| A10 | INV-06 | [core/candidates](../../../packages/core/src/candidates.ts) | [core/authorize](../../../packages/core/test/authorize.test.mjs)<br>[provider-casl/authorize-casl](../../../packages/provider-casl/test/authorize-casl.test.mjs) | U | serviceはhuman向けの許可を継承しない |
| A11 | INV-07 | [core/authorize](../../../packages/core/src/authorize.ts) | [core/authorize](../../../packages/core/test/authorize.test.mjs)<br>[v2-15-authorization](../../../test/contracts/v2-15-authorization.test.mjs) | U | 優先順位と理由を照合。未知roleと未登録属性・操作を区別 |
| A12 | INV-18 INV-19 | [core/compile](../../../packages/core/src/compile.ts)<br>[core/authorize](../../../packages/core/src/authorize.ts) | [core/compile-policy](../../../packages/core/test/compile-policy.test.mjs)<br>[core/authorize](../../../packages/core/test/authorize.test.mjs) | U | 不変の参照・provider版に束縛し同一入力で決定的 |
| Q03 | INV-19 | [scripts/package-check](../../../scripts/package-check.mjs)<br>[scripts/check-boundaries](../../../scripts/check-boundaries.mjs) | [check-boundaries](../../../test/scripts/check-boundaries.test.mjs)<br>[consumer/app](../../../test/consumer/app.mjs) | U K | coreの外部依存なし。実tarball・型・未使用機能の非混入 |
| I00 | — | [host/host](../../../examples/reference-host/test/fixture-host.mjs) | [host/host](../../../examples/reference-host/test/host.test.mjs)<br>[host/gateway](../../../examples/reference-host/test/gateway.test.mjs) | U H | 参照GETでcoreとproviderを結合。過去の設計判断は履歴を保存 |
| D01 | INV-09 | [protector-json/project](../../../packages/protector-json/src/project.ts) | [protector-json/project](../../../packages/protector-json/test/project.test.mjs)<br>[projection.property](../../../test/property/projection.property.test.mjs) | U | 登録かつ許可した値だけ新しい木に投影 |
| D02 | INV-09 | [protector-json/structured-read](../../../packages/protector-json/src/structured-read.ts) | [protector-json/draft](../../../packages/protector-json/test/draft.test.mjs)<br>[v2-16-structure](../../../test/contracts/v2-16-structure.test.mjs) | U | 未知・型・Unicode不正を拒否。生成契約だけ配列・深さ2を追加 |
| D03 | INV-10 | [protector-json/protect](../../../packages/protector-json/src/protect.ts) | [protector-json/protect](../../../packages/protector-json/test/protect.test.mjs)<br>[protection.property](../../../test/property/protection.property.test.mjs) | U | raw参照の変更を確定後のbytesに反映しない |
| D04 | INV-08 | [protector-json/write](../../../packages/protector-json/src/write.ts) | [protector-json/write](../../../packages/protector-json/test/write.test.mjs)<br>[write.property](../../../test/property/write.property.test.mjs) | U | 読取と別の書込許可。未知・禁止混在で全体拒否 |
| E01 | INV-10 | [gateway/facade/response](../../../packages/gateway/src/facade/response.ts)<br>[enforcement/read](../../../packages/enforcement/src/read.ts) | [gateway/facade-read](../../../packages/gateway/test/facade-read.test.mjs)<br>[enforcement/read](../../../packages/enforcement/test/read.test.mjs) | U | 検査・封印後のbytesと配送内容が同じ |
| E02 | INV-11 | [enforcement/lifecycle](../../../packages/enforcement/src/lifecycle.ts) | [enforcement/lifecycle](../../../packages/enforcement/test/lifecycle.test.mjs)<br>[plan-kysely/recheck.pg](../../../packages/plan-kysely/test/recheck.pg.mjs) | U P | 版・epochが変われば旧結果を破棄 |
| E03 | INV-14 | [enforcement/evidence](../../../packages/enforcement/src/evidence.ts) | [enforcement/evidence](../../../packages/enforcement/test/evidence.test.mjs)<br>[host/audit](../../../examples/reference-host/test/audit.test.mjs) | U | 非機密証跡と確定済みイベントを分離 |
| E04 | INV-11 | [enforcement/lifecycle](../../../packages/enforcement/src/lifecycle.ts) | [lifecycle.property](../../../test/property/lifecycle.property.test.mjs)<br>[enforcement/owner](../../../packages/enforcement/test/owner.test.mjs) | U | 取消再入・期限後の完了で新状態を上書きしない |
| E05 | INV-14 | [host/metrics](../../../examples/reference-host/src/metrics.mjs) | [host/metrics](../../../examples/reference-host/test/metrics.test.mjs) | U | 識別子なしの理由・検査指標。出力障害で判断を変更しない |
| I01 | INV-02 | [plan-kysely/index](../../../packages/plan-kysely/src/index.ts) | [plan-kysely/rls.pg](../../../packages/plan-kysely/test/rls.pg.mjs)<br>[plan-kysely/ticket-http.pg](../../../packages/plan-kysely/test/ticket-http.pg.mjs) | P | PGの他tenant行を件数・内容に出さない |
| I02 | INV-12 | [plan-kysely/list](../../../packages/plan-kysely/src/list.ts)<br>[gateway/facade/list](../../../packages/gateway/src/facade/list.ts) | [plan-kysely/list.pg](../../../packages/plan-kysely/test/list.pg.mjs)<br>[plan-kysely/ticket-http.pg](../../../packages/plan-kysely/test/ticket-http.pg.mjs) | P | LIMIT前の認可と全ページの詳細bytes・順序の一致 |
| I03 | INV-11 | [host/ticket-detail/pg-operations](../../../examples/reference-host/src/ticket-detail/pg-operations.mjs) | [plan-kysely/ticket-write.pg](../../../packages/plan-kysely/test/ticket-write.pg.mjs)<br>[plan-kysely/toctou.pg](../../../packages/plan-kysely/test/toctou.pg.mjs) | P | 失効と更新のロック順を確定、古い版で更新しない |
| I04 | INV-12 | [plan-kysely/cursor](../../../packages/plan-kysely/src/cursor.ts) | [plan-kysely/cursor](../../../packages/plan-kysely/test/cursor.test.mjs)<br>[plan-kysely/ticket-http.pg](../../../packages/plan-kysely/test/ticket-http.pg.mjs) | U P | 本人・条件・権限版・期限を継続に束縛 |
| I05 | INV-13 | [protector-json/write](../../../packages/protector-json/src/write.ts) | [host/ticket-write](../../../examples/reference-host/test/ticket-write.test.mjs)<br>[plan-kysely/ticket-write.pg](../../../packages/plan-kysely/test/ticket-write.pg.mjs) | U P | 管理列を一般PATCHから除外。混在でも一部更新なし |
| I06 | INV-14 INV-15 | [audit/event](../../../packages/audit/src/event.ts)<br>[audit-kysely/index](../../../packages/audit-kysely/src/index.ts) | [audit/event](../../../packages/audit/test/event.test.mjs)<br>[plan-kysely/outbox.pg](../../../packages/plan-kysely/test/outbox.pg.mjs)<br>[plan-kysely/ticket-write.pg](../../../packages/plan-kysely/test/ticket-write.pg.mjs) | U P | 値なしの不変scope。決定監査と取引内の成功outboxを分離 |
| I07 | INV-15 | [host/ticket-detail/pg-operations](../../../examples/reference-host/src/ticket-detail/pg-operations.mjs) | [plan-kysely/receipts.pg](../../../packages/plan-kysely/test/receipts.pg.mjs)<br>[plan-kysely/ticket-write.pg](../../../packages/plan-kysely/test/ticket-write.pg.mjs) | P | 確定応答喪失後も同じ受領証、内容違いは競合 |
| I08 | INV-18 | [host/pap](../../../examples/reference-host/src/pap.mjs) | [host/pap](../../../examples/reference-host/test/pap.test.mjs)<br>[plan-kysely/pap.pg](../../../packages/plan-kysely/test/pap.pg.mjs) | U P | 公開・有効化の権限、CAS・epoch・監査を保持。PAPは削除対象外 |
| I09 | — | [audit/event](../../../packages/audit/src/event.ts)<br>[試験用Retraced](../../../test/support/retraced.ts)<br>[host/projects](../../../examples/reference-host/src/projects.mjs) | [audit/retraced](../../../packages/audit/test/retraced.test.mjs)<br>[host/resources](../../../examples/reference-host/test/resources.test.mjs)<br>[host/retraced/i09.integration](../../../examples/reference-host/retraced/i09.integration.mjs) | U H | 第二業務・mockを維持。実RetracedはI1-09の過去記録のみ。再受入時は実配送・閲覧scopeを再確認 |
| I10 | INV-11 | [host/membership](../../../examples/reference-host/src/membership.mjs) | [host/cursor](../../../examples/reference-host/test/cursor.test.mjs)<br>[plan-kysely/ticket-http.pg](../../../packages/plan-kysely/test/ticket-http.pg.mjs) | U P | 本人ごとの権限版で対象だけを失効 |
| G01 | — | [identity-jose/index](../../../packages/identity-jose/src/index.ts) | [identity-jose/verify](../../../packages/identity-jose/test/verify.test.mjs)<br>[plan-kysely/ticket-write.pg](../../../packages/plan-kysely/test/ticket-write.pg.mjs) | U P | 署名・発行者・宛先・期限・用途と本人資格を検査 |
| G02 | — | [identity-jose/jwks](../../../packages/identity-jose/src/jwks.ts) | [identity-jose/jwks](../../../packages/identity-jose/test/jwks.test.mjs) | U | 鍵の取得先固定、更新・不明鍵・期限切れ |
| G03 | — | [gateway/body](../../../packages/gateway/src/body.ts) | [gateway/gateway](../../../packages/gateway/test/gateway.test.mjs)<br>[gateway/json](../../../packages/gateway/test/json.test.mjs)<br>[host/ticket-detail](../../../examples/reference-host/test/ticket-detail.test.mjs) | U | 実chunk累積とUTF-8・上限・未読接続の終了 |
| G04 | INV-11 | [gateway/facade/read](../../../packages/gateway/src/facade/read.ts) | [gateway/concurrency](../../../packages/gateway/test/concurrency.test.mjs)<br>[host/ticket-detail](../../../examples/reference-host/test/ticket-detail.test.mjs)<br>[plan-kysely/ticket-write.pg](../../../packages/plan-kysely/test/ticket-write.pg.mjs) | U P | 失効・締切・切断後の結果を返さない |
| G05 | INV-17 | [gateway/mark](../../../packages/gateway/src/mark.ts)<br>[gateway/upstream](../../../packages/gateway/src/upstream.ts) | [gateway/mark](../../../packages/gateway/test/mark.test.mjs)<br>[gateway/upstream](../../../packages/gateway/test/upstream.test.mjs)<br>[host/upstream](../../../examples/reference-host/test/upstream.test.mjs)<br>[host/gateway](../../../examples/reference-host/test/gateway.test.mjs) | U | 登録経路と許可先に限定。直接の登録口は非公開 |
| G06 | INV-17 | [gateway/index](../../../packages/gateway/src/index.ts)<br>[gateway/body](../../../packages/gateway/src/body.ts) | [gateway/gateway](../../../packages/gateway/test/gateway.test.mjs)<br>[host/gateway](../../../examples/reference-host/test/gateway.test.mjs) | U | stream・添付・未知形式を通さない |
| L01 | INV-16 | [dlp/scan](../../../packages/dlp/src/scan.ts) | [dlp/scan](../../../packages/dlp/test/scan.test.mjs)<br>[test/dlp/presidio](../../../test/dlp/presidio.test.mjs) | U L | 正常ゼロと必須検査失敗を分離。停止は原文なし |
| L02 | INV-16 | [dlp/profile](../../../packages/dlp/src/profile.ts)<br>[enforcement/dlp](../../../packages/enforcement/src/dlp.ts) | [dlp/profile](../../../packages/dlp/test/profile.test.mjs)<br>[enforcement/dlp](../../../packages/enforcement/test/dlp.test.mjs) | U | block優先、検査前の出力なし |
| L03 | — | [dlp/text](../../../packages/dlp/src/text.ts)<br>[dlp-detectors/fold](../../../packages/dlp-detectors/src/fold.ts)<br>[dlp-secretlint/range](../../../packages/dlp-secretlint/src/range.ts)<br>[試験用の位置変換](../../../test/support/offsets.ts) | [dlp-detectors/detectors](../../../packages/dlp-detectors/test/detectors.test.mjs)<br>[範囲検査の一致](../../../test/dlp/utf16-range.test.mjs)<br>[dlp/scan](../../../packages/dlp/test/scan.test.mjs) | U | Unicode位置・重複を検証し妥当な範囲だけ置換 |
| L04 | — | [dlp/scan](../../../packages/dlp/src/scan.ts)<br>[dlp-secretlint/port](../../../packages/dlp-secretlint/src/port.ts) | [test/dlp/deadline](../../../test/dlp/deadline.test.mjs)<br>[dlp-secretlint/secretlint](../../../packages/dlp-secretlint/test/secretlint.test.mjs) | U B | 時間・件数・bytes・取消とlistener解放 |
| L05 | INV-14 | [scripts/dlp-eval](../../../scripts/dlp-eval.mjs) | [test/dlp/eval](../../../test/dlp/eval.test.mjs)<br>[host/metrics](../../../examples/reference-host/test/metrics.test.mjs) | U F | 原文なしで分類別precision・recallと残余を分離 |
| O01 | — | — | — | X | I2の正規APIと直接入口の隔離。v0.2で対象CEと認証構成を決定後に実結合 |
| O02 | INV-20 | — | — | X | I2の公開corpus・検索範囲・引用。v0.2で文書権限と検索前の隔離を検証 |
| O03 | — | — | — | X | I2のTool無効化・入出力検査。v0.2で対象操作と両方向の必須検査を確認 |
| O04 | — | — | — | X | I2の投稿と復旧。v0.2で投稿先を決め二重投稿・期限・旧revisionを検証 |
| X01 | — | [host/presidio-detector](../../../examples/reference-host/test/presidio-detector.mjs) | [test/dlp/presidio](../../../test/dlp/presidio.test.mjs)<br>[integration/presidio/live](../../../integration/presidio/live.mjs) | U L X | 英語の検証専用。D3はモデル権利・精度・停止時拒否の審査後、D4・U1はPAP認可とUI非最終判定の受入後に再開 |

### 凍結版のS番号から受入項目を引く

[凍結版の脅威表](../v0.1/docs/06_Threat_Model.md)の受入IDと[不変条件の索引](../v0.1/docs/12_Security_Invariants.md)で各S番号を明記したINVを別々に転記した。直接のINVがない8件も受入IDから上表の適用範囲と保留理由を確認できる。INV-19にはS番号がない。証拠欄の記号SはSBOMを指す。

| シナリオ | 脅威表の受入ID | 直接参照する不変条件 |
|---|---|---|
| S01 | A02 A03 I01 | INV-02 |
| S02 | A04 A05 | INV-01 INV-03 |
| S03 | A06 A07 | INV-04 INV-05 |
| S04 | G01 G02 | — |
| S05 | E02 I03 G04 | INV-11 |
| S06 | I02 I04 | INV-12 |
| S07 | D01 D02 | INV-08 INV-09 |
| S08 | I05 | INV-08 INV-13 |
| S09 | L01 L02 | INV-16 |
| S10 | D03 E01 | INV-10 |
| S11 | L03 | — |
| S12 | A08 G03 L04 | — |
| S13 | G05 O01 | INV-17 |
| S14 | O02 | INV-20 |
| S15 | O03 | — |
| S16 | E03 I06 L05 | INV-14 |
| S17 | I07 O04 | INV-15 |
| S18 | A09 I08 | INV-18 |
| S19 | Q01 Q02 | — |
| S20 | G06 | INV-17 |
| S21 | I04 E02 | INV-11 |
| S22 | I06 I09 | — |
| S23 | E04 G04 | INV-11 |
| S24 | I02 O02 | — |
| S25 | A10 | INV-06 |
| S26 | A09 A11 | INV-07 |
| S27 | E05 I10 | — |

## 2. 旧v2の保証

[Option D](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/plan/option-d.md)のD番号は第1節のD01〜04と別の体系。[脅威モデル](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/security/THREAT_MODEL.md)のT番号、[代理・MCPの保存表](../v2-13/deferred-mcp.md)のM番号を併記した。旧試験欄は `v2/packages/*/test/` と `v2/test/{gate,scripts}/` のファイル名。全36ファイル（TypeScript 35、Python 1）の実行根拠は検証記録の旧版欄。右側では本人HTTPで成立する部分と移植待ちの部分を区別する。

[旧作業規約](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/AGENTS.md) §3との対応は、1 封印＝V05・08・09、2 単一定義＝V02・05・13、3 資格＝V02・04、4 委任＝V03・04、5 SQL＝V03、6 DLP＝V06・07、7 取引と監査＝V08〜11・16、8 依存＝V01。製品の依存方向は[ADR-065](../../adr/ADR-065-unified-architecture.md)と[ADR-070](../../adr/ADR-070-private-route-registration.md)に従う。

| 行 | 出典 | 旧試験 | 統合先 | 試験・利用側 | 証拠 | 判断と残件 |
|---|---|---|---|---|---|---|
| V01 | D01 D02 T-10 M7 | `disposable-db.test.ts` | [scripts/check-boundaries](../../../scripts/check-boundaries.mjs)<br>[scripts/package-check](../../../scripts/package-check.mjs) | [check-boundaries](../../../test/scripts/check-boundaries.test.mjs)<br>[consumer/ticket](../../../test/consumer/ticket.mjs) | U K P | 固定依存・隔離DB・実tarball。Node 22とPG16の5単位から26とPG17の13単位へ。workerd・lock・CI移植はV2-24〜25 |
| V02 | D03 T-09 M1 | `contract.test.ts`<br>`hono-adapter.test.ts` | [contract/resource](../../../packages/contract/src/resource.ts)<br>[identity-jose/profile](../../../packages/identity-jose/src/profile.ts)<br>[gateway/bearer](../../../packages/gateway/src/bearer.ts) | [contract](../../../packages/contract/test/contract.test.mjs)<br>[v2-14-ticket](../../../test/contracts/v2-14-ticket.test.mjs)<br>[identity-jose/verify](../../../packages/identity-jose/test/verify.test.mjs)<br>[plan-kysely/ticket-write.pg](../../../packages/plan-kysely/test/ticket-write.pg.mjs) | U P | 分類必須、公開メタなし。非対称署名と用途を検査しHTTP本人に固定。JWTのroleを採用せずホストが所属・版を確定 |
| V03 | D04 T-01 T-02 M2 | `provider.test.ts`<br>`property.test.ts`<br>`sql-compiler.test.ts` | [core/plan](../../../packages/core/src/plan.ts)<br>[provider-casl/provider](../../../packages/provider-casl/src/provider.ts)<br>[plan-kysely/index](../../../packages/plan-kysely/src/index.ts) | [v2-15-authorization](../../../test/contracts/v2-15-authorization.test.mjs)<br>[plan-kysely/ticket-authorization.pg](../../../packages/plan-kysely/test/ticket-authorization.pg.mjs)<br>[plan-kysely/equivalence.pg](../../../packages/plan-kysely/test/equivalence.pg.mjs) | U P | tenant・NULL・拒否・行集合を照合。旧Mongo演算子やSQL文字列の互換は約束せず、strict/1外は拒否 |
| V04 | T-03 T-04 M2 M3 | `delegation.test.ts`<br>`mcp-adapter.test.ts` | [gateway/facade/list](../../../packages/gateway/src/facade/list.ts)<br>[contract/schema](../../../packages/contract/src/schema.ts) | [plan-kysely/ticket-write.pg](../../../packages/plan-kysely/test/ticket-write.pg.mjs)<br>[v2-14-structure](../../../test/contracts/v2-14-structure.test.mjs)<br>[plan-kysely/ticket-http.pg](../../../packages/plan-kysely/test/ticket-http.pg.mjs) | U P X | 代理資格を拒否、公開メタなし、本人一覧の上限50。MCPの上限10・両権限の積・実JSON-RPCはADR-068で保留 |
| V05 | T-06 M4 | `masks.test.ts`<br>`protector.test.ts` | [protector-json/structured-read](../../../packages/protector-json/src/structured-read.ts)<br>[protector-json/protect](../../../packages/protector-json/src/protect.ts) | [v2-16-structure](../../../test/contracts/v2-16-structure.test.mjs)<br>[protector-json/internals](../../../packages/protector-json/test/internals.test.mjs) | U | 生成契約の深さ2・配列・部分マスク。末端の許可63通り、空配列・最終要素異常・改変を照合。試験用封印口を配布しない |
| V06 | D07 T-07 M4 | `presidio.test.ts`<br>`presidio.live.test.ts`<br>`d07.live.test.ts` | [dlp/scan](../../../packages/dlp/src/scan.ts)<br>[host/presidio-detector](../../../examples/reference-host/test/presidio-detector.mjs) | [test/dlp/presidio](../../../test/dlp/presidio.test.mjs)<br>[integration/presidio/live](../../../integration/presidio/live.mjs)<br>[host/ticket-detail](../../../examples/reference-host/test/ticket-detail.test.mjs) | U L | 外部不要時0呼出しは信頼設定のみ。Ticketの対象titleは必須、検出と障害を区別。旧managerの特例・日本語は提供しない |
| V07 | D07 T-07 | `presidio-startup.live.test.ts`<br>`startup-projection.test.ts`<br>`startup-results.test.ts`<br>`test_presidio_readiness.py` | [readiness](../../../integration/presidio/readiness.py)<br>[host/presidio-detector](../../../examples/reference-host/test/presidio-detector.mjs) | [integration/presidio/startup](../../../integration/presidio/startup.mjs)<br>[v2-16-structure](../../../test/contracts/v2-16-structure.test.mjs) | L U | 起動5条件で一覧と詳細。起動投影・集計とPERSONを含む起動判定の試験をV2-23で移設 |
| V08 | T-06 T-08 M4 | `enforce-read-list.test.ts`<br>`node-server.live.test.ts` | [gateway/facade/response](../../../packages/gateway/src/facade/response.ts)<br>[enforcement/list](../../../packages/enforcement/src/list.ts) | [gateway/facade-read](../../../packages/gateway/test/facade-read.test.mjs)<br>[plan-kysely/ticket-http.pg](../../../packages/plan-kysely/test/ticket-http.pg.mjs)<br>[host/metrics](../../../examples/reference-host/test/metrics.test.mjs) | U P | 封印済み応答、上限、期限と非機密指標。独自Hono入口とOTel接続は製品に移さない |
| V09 | D08 T-05 T-07 T-08 | `enforce-write.test.ts`<br>`pg-outbox.live.test.ts`<br>`d08.live.test.ts` | [gateway/facade/write](../../../packages/gateway/src/facade/write.ts)<br>[host/ticket-detail/pg-operations](../../../examples/reference-host/src/ticket-detail/pg-operations.mjs) | [test/integration/write-cases](../../../test/integration/write-cases.mjs)<br>[plan-kysely/ticket-write.pg](../../../packages/plan-kysely/test/ticket-write.pg.mjs)<br>[host/ticket-write](../../../examples/reference-host/test/ticket-write.test.mjs) | U P W | 閉じたPATCH、項目拒否を競合より優先。更新後の保護か成功監査の失敗で取消、拒否監査を別に保持 |
| V10 | D09 T-11 M6 | `d09-freshness.live.test.ts` | [host/ticket-detail/pg-host](../../../examples/reference-host/src/ticket-detail/pg-host.mjs)<br>[gateway/facade/list](../../../packages/gateway/src/facade/list.ts) | [plan-kysely/ticket-http.pg](../../../packages/plan-kysely/test/ticket-http.pg.mjs)<br>[plan-kysely/ticket-write.pg](../../../packages/plan-kysely/test/ticket-write.pg.mjs)<br>[host/ticket-detail](../../../examples/reference-host/test/ticket-detail.test.mjs) | U P | 所属・行・集合と期限を再確認。コメントは非開示、再導入時は親子双方の並行変更を再試験 |
| V11 | D09 T-13 | `d09-recovery.live.test.ts` | [audit-kysely/index](../../../packages/audit-kysely/src/index.ts)<br>[host/ticket-detail/pg-delivery](../../../examples/reference-host/src/ticket-detail/pg-delivery.mjs) | [plan-kysely/outbox.pg](../../../packages/plan-kysely/test/outbox.pg.mjs)<br>[plan-kysely/ticket-write.pg](../../../packages/plan-kysely/test/ticket-write.pg.mjs) | P W | 未配送を保持し再開。同一IDを合成受信側で重複排除。実運用は受信先決定後に再受入 |
| V12 | D05 M5 | `ticket-model.test.ts`<br>`contract-negative.gate.test.ts` | [host/ticket-detail/host](../../../examples/reference-host/src/ticket-detail/host.mjs) | [v2-05-ticket](../../../test/contracts/v2-05-ticket.test.mjs)<br>[host/ticket-detail](../../../examples/reference-host/test/ticket-detail.test.mjs)<br>[plan-kysely/ticket-http.pg](../../../packages/plan-kysely/test/ticket-http.pg.mjs)<br>[test/integration/write-cases](../../../test/integration/write-cases.mjs) | U P | 固定の許可・拒否・障害を操作別に確認。本人HTTP生成2,000件以上と独立集計はV2-23で移植 |
| V13 | D06 M5 | `single-source-propagation.gate.test.ts`<br>`stored-column.gate.test.ts` | [contract/resource](../../../packages/contract/src/resource.ts)<br>[host/project/settings](../../../examples/reference-host/src/project/settings.mjs) | [v2-14-ticket](../../../test/contracts/v2-14-ticket.test.mjs)<br>[v2-21-project](../../../test/contracts/v2-21-project.test.mjs)<br>[plan-kysely/project.pg](../../../packages/plan-kysely/test/project.pg.mjs) | U P K | 実列の分類変更を開示・更新・監査に反映。旧未登録列の取得回数と登録前後は別の試験としてV2-23へ |
| V14 | D10 M6 | `d10.live.test.ts` | [host/project/host](../../../examples/reference-host/src/project/host.mjs) | [v2-21-project](../../../test/contracts/v2-21-project.test.mjs)<br>[plan-kysely/project.pg](../../../packages/plan-kysely/test/project.pg.mjs)<br>[integration/presidio/project](../../../integration/presidio/project.mjs) | U P K L | Projectの本人所有・同一tenant管理者・アーカイブ拒否。機密化後は管理者も開示・更新不可。旧G4工数を転用しない |
| V15 | D11 T-12 M6 | `shadow.test.ts`<br>`shadow-window.test.ts`<br>`d11.live.test.ts` | [host/shadow](../../../examples/reference-host/src/shadow.mjs) | [host/shadow](../../../examples/reference-host/test/shadow.test.mjs)<br>[plan-kysely/shadow.pg](../../../packages/plan-kysely/test/shadow.pg.mjs)<br>[plan-kysely/observation](../../../packages/plan-kysely/test/observation.test.mjs) | U P C | 合成Shadowの状態・観測欠落・副作用を確認。旧集計窓と全ページ差分の保存はV2-23へ。実ホスト・Dualは別判断 |
| V16 | D12 T-08 M6 | `d12.live.test.ts` | [gateway/facade/write](../../../packages/gateway/src/facade/write.ts)<br>[host/ticket-detail/decisions](../../../examples/reference-host/src/ticket-detail/decisions.mjs) | [plan-kysely/ticket-write.pg](../../../packages/plan-kysely/test/ticket-write.pg.mjs)<br>[host/ticket-detail](../../../examples/reference-host/test/ticket-detail.test.mjs)<br>[plan-kysely/ticket-http.pg](../../../packages/plan-kysely/test/ticket-http.pg.mjs) | U P | 本人5経路で資格を検査。期限・監査障害・副作用を経路別の独立表にまとめるのはV2-23。MCPの件数は加算しない |
| V17 | D03 D05 D12 | `candidate.test.ts`<br>`d12-results.test.ts`<br>`week6-decision.test.ts` | [scripts/bench](../../../scripts/bench.mjs)<br>[scripts/bench-dlp](../../../scripts/bench-dlp.mjs) | [seed固定](../../../test/scripts/property-seeds.test.mjs)のみ。V2-22時点では判定器未移植 | U B H | 標準予算と旧判定器の回帰を分離。候補・欠測・三状態・正式D03は[V2-23で再集計・境界試験と旧版の復元を分離](../v2-23/migration.md)。[実行記録](../../measurements/V2-23-migration.md)。旧NO-GO維持 |

### 旧v2のT番号から保証を引く

旧v2のT番号と凍結版のS番号は採番と対象が異なる。T番号から上表のV番号で移植先をたどる。同じ番号のSとの対応や全機能の合格を意味しない。

| 脅威 | 保証 |
|---|---|
| T-01 | V03 |
| T-02 | V03 |
| T-03 | V04 |
| T-04 | V04 |
| T-05 | V09 |
| T-06 | V05 V08 |
| T-07 | V06 V07 V09 |
| T-08 | V08 V09 V16 |
| T-09 | V02 |
| T-10 | V01 |
| T-11 | V10 |
| T-12 | V15 |
| T-13 | V11 |

### 対象外の再開条件

- M1〜7の代理・MCP部分は[ADR-068](../../adr/ADR-068-deferred-mcp-delegation.md)で保留。ADR-036と公開範囲の決定、SDK・lock再審査、固定履歴の復元後に、チャネル固定・空権限・多段委任・権限の積・二主体監査・実JSON-RPCを再検証する。次の表では、上の旧試験に付けたM番号、再開時に関連して点検する範囲、[V2-26で実際に確認した本人HTTP](../../measurements/V2-26-cleanup.md)を分ける。再開時の関連項目は当時の検討範囲で、再開の合格実績には含めない。

| 保存ID | 旧試験の対応 | 再開時の関連項目 | 本人HTTPへの引継ぎ | 範囲の理由 |
|---|---|---|---|---|
| M1 | V02 | V02 | V02・04 | 資格処理に加え、本人入口の代理拒否を確認 |
| M2 | V03・04 | V03・04 | V03・04 | 本人の行・項目の認可 |
| M3 | V04 | V04・05 | V02・04・08 | 再開時は保護も対象。本人分は公開Schema、入口、応答を確認し、投影はM4に集約 |
| M4 | V05・06・08 | V05・06・08・09 | V05〜09 | 更新時の保護に加え、本人分では起動確認V07も実施 |
| M5 | V12・13 | V12・13 | V12・13 | 契約と変更伝播 |
| M6 | V10・14〜16 | V10〜16 | V10・11・14〜16 | 本人分は復旧V11を含む。生成・変更伝播V12・13はM5で確認 |
| M7 | V01 | V01 | V01、V2-25配布 | 現行の配布検査を追加 |

- [外部検査](../v2-17/dlp.md)は英語の合成例に限定。日本語・混在文は見落とし対策、言語別のコーパス再評価とPO受入後に再開する。検証用adapterの配布はD3承認後に別途審査。固定検査器の日本語評価を外部検査の証拠に使わない。
- 旧版の特権による原文取得・機密項目更新は[ADR-069](../../adr/ADR-069-structured-read-protection.md)の上限に従い廃止。対象を広げる場合は分類・項目権限・検査・監査の契約とADRを先に見直す。Shadow・OTelの接続はホスト責任。実ホストは対象と期間のPO指定後に観測し、Dual・切替・受信先の運用受入を分ける。

## 3. 旧Ticketの比較をどう読むか

[旧入力](../../../test/gate/reference.mjs)は所有者を担当者に写した合成例。統合先は[ADR-063](../../adr/ADR-063-integrated-ticket-contract.md)と[独立した期待表の第4節](../v2-05/ticket-contract.md)に従う。Cの件数と、統合先で対応する挙動を検証した試験を示す。3実装を同じ入力で同時に実行した件数ではない。

| 入力 | 旧比較の差 / 件数 | 統合後の期待値 | 試験 |
|---|---:|---|---|
| normal 詳細1・4、2・3、5・6 | 2/2、2/2、0/2 | 1・4は200でid・title・statusとETag。別担当・制限・別tenant・不在は404 | [詳細](../../../examples/reference-host/test/ticket-detail.test.mjs)、[項目](../../../test/contracts/v2-05-ticket.test.mjs) |
| normal 一覧1件・全件 | 2/2 | 担当かつ制限なしの1→4。上限50、終端cursor省略、総数なし | [一覧と詳細の一致](../../../packages/plan-kysely/test/ticket-http.pg.mjs) |
| normal PATCH3・5・6、1の版違い・内部メモ・追加状態、1の許可 | 1/3、1/3、0/1 | 順に404が3件、409・400・400、200。最後だけ1更新・1受領証・1成功監査 | [共通期待値](../../../test/integration/write-cases.mjs)、[取引](../../../packages/plan-kysely/test/ticket-write.pg.mjs) |
| otherOwner PATCH2 | 1/1 | 別担当は404、更新なし。所有と担当は別に検査 | [独立行モデル](../../../packages/plan-kysely/test/ticket-authorization.pg.mjs)、[更新](../../../examples/reference-host/test/ticket-write.test.mjs) |
| revoked 詳細・一覧・PATCH | 1/3 | 役割取消後は404・403・404。資格自体が無効なら401 | [詳細](../../../examples/reference-host/test/ticket-detail.test.mjs)、[一覧](../../../packages/plan-kysely/test/ticket-http.pg.mjs)、[更新](../../../packages/plan-kysely/test/ticket-write.pg.mjs) |

[Project](../v2-21/project.md)は別資源。V14の既存列の機密化はV13の未登録列追加と区別する。本人HTTPの5経路は詳細・一覧・PATCH・受領証照会2形式。旧5経路の末尾2つはMCPであり、件数一致で置換済みにしない。

## 4. 削除の再判定

| 対象 | 保留理由と次の確認 |
|---|---|
| ルートの製品13単位・参照ホスト | 維持。旧セッションの同一操作だけをV2-26で閉じる。PAP、所属管理、旧Workspace/Project、監査配送の固有試験は維持 |
| `integration/ticket/` | V2-23で[共通更新試験](../../../test/integration/write-cases.mjs)と4本のスクリプトの期待値を移す。SQLite・PG双方のimportを変更し、旧ディレクトリを外して再実行する |
| `comparison/v2-04/`、旧例・DB | V2-23で第3節の19件、比較不能・記録欠落、V12〜13・16の固定・生成・実列・障害注入を独立な期待値とともに保存する。本人分だけで生成2,000件以上、正当な許可あり、誤許可・越境・権限外更新・未検査原文配送が各0件を要求 |
| 旧5パッケージ、試験基盤・測定器 | V2-23でV01〜17の試験と集計、起動5条件、基準CASL、D03の手順・候補・lock・三状態判定を再現可能にする。[D03](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/plan/d03-measurement-protocol.md)の正式比較は公開候補で行う。追加最適化は保留。固定履歴からの復元だけで本人HTTPの移植済みとはしない |
| 両workspace、利用側lock、3本のCI | V2-24で依存再審査と設定統合。V2-25で[実行環境別の検査](../v2-12/runtime-matrix.md)を移す。Nodeとworkerdの同じ利用例、実PG・実Presidio、配布・性能・メモリ・夜間検査の証拠を揃える |
| 旧文書、規約、保留資料 | V2-26で固定履歴との差・復元、撤回と新規checkoutを検証。削除と同時にリンクと本表の検査元を保存先へ変更。[V2-27](../../measurements/V2-27-guides.md)で旧ADRの出典・測定記録・凍結manifestを確認 |

[V2-26の判定と撤回結果](../../measurements/V2-26-cleanup.md)に基づき、移植元の照合先を固定した。履歴のあるルートで `node docs/plan/v2-22/check.mjs` を実行すると、削除前のコミットから試験一覧・脅威・計画を読み、現在の表と照合する。通常の製品試験はGit履歴を必要としない。対応漏れ・重複・リンク切れを検出する補助であり、挙動の正しさは各試験で確かめる。
