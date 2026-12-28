# REL-01　Developer Preview の配布仕様

[初回リリース計画](../first-release.md)のうち、配布単位、版、利用側が必要とする依存と入口を定める。[ADR-064](../../adr/ADR-064-first-release-policy.md)、[ADR-066](../../adr/ADR-066-public-api.md)、[ADR-067](../../adr/ADR-067-runtime-support.md)、[ADR-070](../../adr/ADR-070-private-route-registration.md)に従う。[検証結果](../../measurements/REL-01-distribution.md)も参照。

**13パッケージはすべて `0.1.0` とし、ソースと通常梱包は `private: true` を維持する。** [REL-07の公開候補](../rel-07/publication.md)だけは許可した13件の検査済みコピーに公開設定を適用し、別の審査値で照合する。 ルートと参照ホストは開発専用の `0.0.0` のまま。公開名と[依存・権利表示の確認状況](../../measurements/REL-06-dependencies.md)はREL-06に記録する。公開の許可、タグ作成、npm配布は含まない。

## 名前、入口、依存

製品名と表の短い内部依存名には `@accesskit-js/` を付ける。`.` はパッケージ直下を表す。全パッケージがESMで、Nodeの範囲は `>=26.13.0 <27`。実行用JSと型宣言を対応付け、型の条件を先に評価する。各パッケージの `./package.json` はメタデータ参照用。Web標準で確認する範囲は[実行環境の表](../v2-12/runtime-matrix.md)に従う。

| 製品名 | 初回に予定する入口（計20） | 直接依存 | 利用側のpeer |
|---|---|---|---|
| contract | `.` | @sinclair/typebox 0.34.52 | — |
| core | `.` | — | — |
| provider-casl | `.` | @casl/ability 7.1.3 | core |
| protector-json | `.` | — | core |
| dlp | `.` | — | — |
| dlp-detectors | `./email`、`./phone` | libphonenumber-js 1.13.17 | dlp |
| dlp-secretlint | `.` | @secretlint/core 14.1.0 | dlp |
| enforcement | `.` | — | core、dlp、protector-json |
| gateway | `.`、`./json`、`./upstream`、`./facade` | hono 4.13.23 | identity-jose。Facadeを使う場合はcore、enforcement、protector-jsonも必要 |
| identity-jose | `.`、`./jwks` | jose 6.2.19 | — |
| plan-kysely | `.`、`./cursor`、`./list` | — | core、kysely 0.29.9 |
| audit | `.` | — | — |
| audit-kysely | `.` | — | audit、kysely 0.29.9 |

- workspace内の製品参照は `workspace:*` を使う。梱包後の製品間依存とpeerはすべて `0.1.0` に固定する。ホストはcoreなどのインスタンスを共有する。Kyselyも検証済みの版だけを指定する。
- Gatewayの任意peerは上記3つに限る。Gateway本体とidentity-joseだけの利用側でも型検査と実行を行う。Facadeは `@accesskit-js/gateway/facade` から使う。旧 `@accesskit-js/facade` と `@accesskit-js/gateway/route` は提供しない。
- provider-caslの `PROVIDER_VERSION` は `@accesskit-js/provider-casl@0.1.0+@casl/ability@7.1.3` となる。認可の意味論 `strict/1`、HTTPの `/v1/`、資源契約の版は独立して維持する。

## REL-02で除外した入口

[ADR-071](../../adr/ADR-071-preview-export-boundaries.md)に従い、REL-01の非公開tarballに残っていた2入口を除外した。[公開API仕様](../v2-11/public-api.md)と[配布検査用の一覧](../../../test/consumer/public-surface.json)を[利用側から照合](../../measurements/REL-02-boundaries.md)する。

| 除外した入口 | 移設先と維持する保証 |
|---|---|
| `@accesskit-js/dlp-detectors/offsets` | [Secretlint内部のUTF-16範囲検査](../../../packages/dlp-secretlint/src/range.ts)を固定検査器と同じ入力で比較する。コードポイントからの変換は[Presidioの試験用](../../../test/support/offsets.ts)に限定する |
| `@accesskit-js/audit/retraced` | [試験用adapter](../../../test/support/retraced.ts)でイベント検証、送信先の契約、再送を確認する。[ADR-048](../../adr/ADR-048-retraced-real-integration.md)は未採択 |

非公開の参照ホスト、合成データ・DDL、試験用機能、旧workspace、MCP・代理実行、Presidio adapter は配布対象外。[Quickstart](../../quickstart.md)では空の利用側に標準構成を導入する。例の合成データは利用側だけに置く。公開手順と許可リストの審査はREL-07、運用と復旧はREL-08、公開対象・版の承認はREL-14以降に行う。

## 検証と撤回

[開発ガイド](../../README.md)に従い、型・生成・依存境界、実サービス、標準とPG付きの配布検査を行う。[manifest検査](../../../scripts/product-manifest.mjs)をworkspaceと実tarballの双方に適用し、入口集合、JSと宣言の対応、版、Node範囲、非公開設定、任意peerのずれを拒否する。利用側では20入口をNodeとTypeScriptのNodeNextで解決し、除外した2入口の解決が失敗することも確認する。

製品名・版・依存を変更する場合は[利用側lockの更新手順](../v2-24/workspace.md)を適用する。不一致なら配布を止め、製品manifest、providerの版、依存一覧、利用側3構成のlockと審査値、対応するSBOMと試験を同じ候補に戻す。
