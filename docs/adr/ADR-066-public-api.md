# ADR-066 | 初回リリースの公開APIとホストの責任

> 2026-12-21追記　[ADR-070](ADR-070-private-route-registration.md)が配布単位と依存方向、経路のimport先を更新した。Facadeは `@accesskit/gateway/facade`、経路登録はGateway内部とし、基本構成は13単位。以下は当初の決定。

- 状態　**accepted**（V2-11、2026-12-21 JST、POが提案どおり採択）
- 前提　[ADR-063 Ticket統合契約](ADR-063-integrated-ticket-contract.md)・[ADR-064 初回リリース方針](ADR-064-first-release-policy.md)・[ADR-065 統合アーキテクチャ](ADR-065-unified-architecture.md) は採択済み。
- 決定範囲　[公開API仕様案](../plan/v2-11/public-api.md)のimport先、名前、型、失敗時の契約、利用者とホストの責任。実行環境はV2-12、配布単位・版・最終的なexportsはRELで決める。

## 決定

**本人のHTTP操作には `@accesskit/gateway` と `@accesskit/facade` を組み合わせる。** 利用者は検証器と主体の解決方法を指定し、操作ごとにホストの `prepare` を渡す。生成される入口は `Gateway.fetch(Request)` 一つとする。Ticket固有の設定、取引、監査先を製品側に埋め込まない。

| 案 | 組込み時の効果 | 判断 |
|---|---|---|
| 現在importできる全機能を利用者に提供 | 封印前の下書きや経路登録まで利用者が扱い、強制処理の順序を各アプリが再現する必要がある | 見送り |
| 全機能を一つの新しいSDKから再export | 導入名を一つにできるが、定義器・HTTP・DB・検査器の実行環境と依存の区別が見えにくい | 見送り |
| HTTPを標準の入口とし、ホスト用の部品を明示 | 既存の依存方向を保ち、操作の組立て方を共有できる。ホスト側の必須確認を型と受入試験の両方で管理する必要がある | 採用 |

## 1. どこまでを公開するか

1. **定義と起動**　`@accesskit/contract` で分類付き資源から版付きのデータを生成し、実行時にホストのcatalog・列対応・権限・保護設定と照合する。定義用パッケージはV2-14で実装する。旧workspaceの同名パッケージやJWT・代理実行機能を取り込まない。
2. **要求と応答**　Bearerの検証結果と現在の所属を区別する。期限、失効、監査、必須DLPを各操作の受入条件とし、クライアントには確定済みの応答か公開エラーだけを渡す。ホストの取引確定と応答の開示は別々に判定する。
3. **ホスト用の部品**　ポリシーのコンパイル、実体認可、保護、検査器、DB、監査の型と操作を提供する。単体の認可結果や投影結果をそのまま送信する経路は設けない。既存の `strict/1` とHTTPの `/v1/` を維持し、旧名の互換入口は増やさない。

## 2. 一覧の入口

Ticketでは `listRoute` を使う。起動時に `checkListResource` で設定を照合し、要求時はFacadeが作った計画をホストが `pageOf` などで適用する。先読みを含む再確認、cursorと監査の取引はホストが一度だけ確定する。

[ADR-055](ADR-055-promoting-postgresql-references.md) の `listPage` と `listPresenterOf` は、ホスト自身がページ制御を選ぶ場合の独立した公開APIとして維持する。`listRoute` の `select` や `finish` 内から `listPage` を呼ばない。独立APIの使用だけでTicketの追加条件を満たすとは扱わない。

## 3. 配布前に解決する境界

現行の開発用tarballでは `gateway/route` や `protector-json` の下書き処理を外部からもimportできる。[ADR-060](ADR-060-composed-routes-and-upstream.md) のリポジトリ内の検査は、ホストプロセス内の任意のコードを隔離しない。「内部用」と記載するだけではADR-064の配布条件を満たさない。

V2-16・18で封印と経路登録の所有者を保ちながら、内部連携を利用側の公開入口から外す。連携元だけが必要とする機能を単にexportsから消して依存先を壊さない。既決の依存方向や配布単位の変更が必要なら実装前にPOが判断する。RELでは公開一覧と配布物の実行時export・型宣言を照合し、内部用入口が残る場合や公開型の解決に内部importが必要な場合は候補を止める。

## 4. 受入と留保

[組込み例](../../test/consumer/ticket-http.ts)と[利用側検証](../measurements/V2-11-public-api.md)で、現行13単位から5経路を構成できることを確認した。V2-20・21では生成から実行までをTicketと第2資源で再検証する。Previewの変更は差分と利用側の修正方法を記録する。安定APIの保証、Presidio adapterの配布、実ホスト導入、公開は今回の採択に含めない。
