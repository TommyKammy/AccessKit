# AccessKit

AccessKit は、アプリケーションに組み込んで HTTP API の認可、応答の保護、監査を行う TypeScript ライブラリです。ホストが本人と所属を確認し、資源契約から生成した項目の分類とポリシーを使って、行と項目ごとに許可を判定します。

**初回の 0.1.0（Developer Preview）を準備中です。** [配布仕様](docs/plan/rel-01/distribution.md)では13パッケージを予定しています。以下はソースから参照例を動かす手順です。npm 配布、安定 API、実ホストでの運用受入は未確定です。

## ソースから試す

Node.js 26.13.0、pnpm 12.23.0 を使い、リポジトリのルートで実行します。Docker や DB は不要です。依存を初めて取得する場合は公式 npm レジストリへの接続が必要です。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run test
pnpm run package:check
```

`test` は型、生成物の一致、依存境界、単体・契約試験を検査します。`package:check` は製品13単位を梱包し、一時的な利用環境で Ticket と Project の契約を生成して読み込みます。結果の JSON で `ok` が `true`、`failures` が空であることを確認します。キャッシュ済みの依存だけで実行する方法と、PostgreSQL・Presidio を使う手順は[開発・検証ガイド](docs/README.md)にあります。

## Ticket の動作を確認する

[参照ホスト](examples/reference-host/README.md)は合成データを使います。本人の Bearer 資格をホストが検証し、Gateway と `@accesskit/gateway/facade` が次の処理をつなぎます。

| 操作 | 確認できること |
|---|---|
| 詳細・一覧 | 担当、テナント、制限区分を確認し、開示を `id`、`title`、`status` に限定。一覧の続きでも権限を再確認 |
| PATCH | 更新項目と期待版を確認。更新、受領証、成功監査の配送記録を同じ取引で確定 |
| 受領証照会 | 確定応答を受け取れなくても、本人が操作 ID で結果を照会。同じ要求を再送しても二重に更新しない |

必須の検査が完了しなければ原文を返しません。Presidio の検証範囲は英語の合成例です。日本語・混在文の自由文検査、MCP、代理実行は初回の対象外です。

## 次に読む資料

- [組込みの型と実装例](test/consumer/ticket-http.ts)と[公開 API の設計](docs/plan/v2-11/public-api.md)
- [開発・検証ガイド](docs/README.md)と[作業規約](AGENTS.md)
- [設計判断](docs/adr/README.md)と[初回リリース計画](docs/plan/first-release.md)
- [旧設計、比較結果、独立レビューの履歴](docs/history/README.md)

[MIT ライセンス](LICENSE)
