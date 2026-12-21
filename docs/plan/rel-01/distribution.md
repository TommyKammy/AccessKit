# REL-01　Developer Preview の配布仕様

[初回リリース計画](../first-release.md)のうち、配布単位、版、利用側が必要とする依存と入口を定める。[ADR-064](../../adr/ADR-064-first-release-policy.md)、[ADR-066](../../adr/ADR-066-public-api.md)、[ADR-067](../../adr/ADR-067-runtime-support.md)、[ADR-070](../../adr/ADR-070-private-route-registration.md)に従う。[検証結果](../../measurements/REL-01-distribution.md)も参照。

**13パッケージを同一の `0.1.0` とし、すべて `private: true` を維持する。** ルートと参照ホストは開発専用の `0.0.0` のまま。製品名の利用可否はREL-06で確認する。公開の許可、タグ作成、npm配布は含まない。

## 名前、入口、依存

製品名と表の短い内部依存名には `@accesskit/` を付ける。`.` はパッケージ直下を表す。全パッケージがESMで、Nodeの範囲は `>=26.13.0 <27`。実行用JSと型宣言を対応付け、型の条件を先に評価する。各パッケージの `./package.json` はメタデータ参照用。Web標準で確認する範囲は[実行環境の表](../v2-12/runtime-matrix.md)に従う。

| 製品名 | 初回に予定する入口（計20） | 直接依存 | 利用側のpeer |
|---|---|---|---|
| contract | `.` | @sinclair/typebox 0.34.52 | — |
| core | `.` | — | — |
| provider-casl | `.` | @casl/ability 7.1.3 | core |
| protector-json | `.` | — | core |
| dlp | `.` | — | — |
| dlp-detectors | `./email`、`./phone` | libphonenumber-js 1.13.17 | dlp |
| dlp-secretlint | `.` | dlp-detectors、@secretlint/core 14.1.0 | dlp |
| enforcement | `.` | — | core、dlp、protector-json |
| gateway | `.`、`./json`、`./upstream`、`./facade` | hono 4.13.23 | identity-jose。Facadeを使う場合はcore、enforcement、protector-jsonも必要 |
| identity-jose | `.`、`./jwks` | jose 6.2.19 | — |
| plan-kysely | `.`、`./cursor`、`./list` | — | core、kysely 0.29.9 |
| audit | `.` | — | — |
| audit-kysely | `.` | — | audit、kysely 0.29.9 |

- workspace内の製品参照は `workspace:*` を使う。梱包後の製品間依存とpeerはすべて `0.1.0` に固定する。ホストはcoreなどのインスタンスを共有する。Kyselyも検証済みの版だけを指定する。
- Gatewayの任意peerは上記3つに限る。Gateway本体とidentity-joseだけの利用側でも型検査と実行を行う。Facadeは `@accesskit/gateway/facade` から使う。旧 `@accesskit/facade` と `@accesskit/gateway/route` は提供しない。
- provider-caslの `PROVIDER_VERSION` は `@accesskit/provider-casl@0.1.0+@casl/ability@7.1.3` となる。認可の意味論 `strict/1`、HTTPの `/v1/`、資源契約の版は独立して維持する。

## 公開前に残る境界

現在の非公開tarballには上記20入口に加え、次の2入口が実際に存在する。[配布検査の一覧](../../../scripts/product-packages.mjs)で `pendingEntries` と区別する。**この状態では公開候補に進めない。** [REL-02の検査](../../measurements/REL-02-boundaries.md)で実行時export、宣言、梱包内容を[公開API仕様](../v2-11/public-api.md)と照合した。2入口の解消案は[ADR-071](../../adr/ADR-071-preview-export-boundaries.md)に記載した。

| 保留入口 | 現在の用途と次の判断 |
|---|---|
| `@accesskit/dlp-detectors/offsets` | [Secretlint adapter](../../../packages/dlp-secretlint/src/port.ts)が範囲検査をimportする。単純に削除すると実行できない。内部連携を外部から隠し、変換・検査の保証を保つ。依存方向や配布単位を変更する場合は実装前にADRとPO判断が必要 |
| `@accesskit/audit/retraced` | [ADR-048](../../adr/ADR-048-retraced-real-integration.md)は未採択。初回の提供範囲から外し、監査ポートと個別配送先の検証を区別する |

非公開の参照ホスト、合成データ・DDL、試験用機能、旧workspace、MCP・代理実行、Presidio adapter は配布対象外。REL-03で空の利用側からQuickstartを再現する。公開手順と公開許可リストの審査はREL-07〜08、公開対象・版の承認はREL-14以降に行う。

## 検証と撤回

[開発ガイド](../../README.md)に従い、型・生成・依存境界、実サービス、標準とPG付きの配布検査を行う。[manifest検査](../../../scripts/product-manifest.mjs)をworkspaceと実tarballの双方に適用し、入口集合、JSと宣言の対応、版、Node範囲、非公開設定、任意peerのずれを拒否する。利用側では22入口をNodeとTypeScriptのNodeNextで解決する。

製品名・版・依存を変更する場合は[利用側lockの更新手順](../v2-24/workspace.md)を適用する。不一致なら配布を止め、製品manifest、providerの版、依存一覧、利用側3構成のlockと審査値、対応するSBOMと試験を同じ候補に戻す。
