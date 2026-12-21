# ADR-070　HTTPの経路登録をGateway内に限定する

- 状態　**accepted**（V2-18、2026-12-21 JST、POが提案どおり採択）
- 変更対象　[ADR-060 §1・2](ADR-060-composed-routes-and-upstream.md)、[ADR-065の配布単位と依存方向](ADR-065-unified-architecture.md)、[ADR-066のimport先と内部連携](ADR-066-public-api.md)
- 維持する条件　[Ticket統合契約](ADR-063-integrated-ticket-contract.md)、経路の出所確認、送信前の上限検査、中断・失効・監査、Web標準部分とNodeホストの分離

## 背景

Facadeが操作を合成して凍結した経路をGatewayが同一性で確かめる。送信長も経路と応答に結び付け、最初のコピー前に一度だけ取得する。採択前は別々のパッケージが共有するため `@accesskit/gateway/route` を開発用tarballからimportできる。リポジトリの依存検査は配布先では働かない。このままではADR-066 §3の公開条件を満たさない。

## 決定

**GatewayとFacadeの実装責任を分けたまま配布単位を一つにする。** 基本構成を14から13単位に変更する。旧利用者向けの互換パッケージは置かない。

| 利用側の入口 | 内容 |
|---|---|
| `@accesskit/gateway` | `createGateway`、Bearer認証とHTTPの型。認可・保護・強制処理の実装をロードしない |
| `@accesskit/gateway/facade` | 現在の `@accesskit/facade` の経路合成と型。Gateway本体やHonoの実行時importを持たない |
| `@accesskit/gateway/json`、`@accesskit/gateway/upstream` | 現行の役割と依存範囲を維持 |
| 内部モジュール | `markRoute`、`isMarked`、`takeSealedLength`。公開exportと公開型から除く |

Gatewayのpeerにcore、enforcement、protector-jsonを移す。Gateway本体だけを使う場合はこの3つを任意とし、Facadeを使うホストは3つとも導入する。実行時にはFacadeだけがcoreとenforcementを使い、protector-jsonとidentity-joseは型参照に限る。外部ライブラリは追加しない。Gatewayだけを使う場合のpeer解決と、同一アプリ内での認可・保護のインスタンス共有を利用側から検証する。

別パッケージのまま経路登録だけをexportsから消すとFacadeのimportも失敗する。別名の内部用exportに移す案は利用側にも登録を許す。ホストが渡す印や確認関数に頼る案は、登録済み経路の同一性をライブラリが確認できなくなる。いずれも採用しない。

## 完了条件と撤回

1. 移植対応表、公開API、workspace、lock、SBOM、参照ホストと利用例を同時に移し、旧名と `gateway/route` を公開入口から除く。旧版の測定記録は残す。
2. 依存検査で登録関数の使用元を制限する。配布物の実行・型検査で内部関数と旧入口を参照できず、正規経路5本が動作し、未登録・複製・差替え経路を拒否することを確認する。
3. Gateway本体とFacadeを別々にbundleして依存範囲を照合する。Web実行、合成HTTP、DB、必須検査と障害試験を再実行する。
4. 不一致時は配布を止める。登録確認を緩めたり公開用の逃げ道を設けたりしない。採択は公開、実ホスト接続、旧workspaceの削除を含まない。

[移植対応表](../plan/v2-10/migration-map.md)・[公開API](../plan/v2-11/public-api.md)・[検証結果](../measurements/V2-18-enforcement.md)に反映した。
