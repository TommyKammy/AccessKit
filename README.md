# AccessKit

AccessKit は、アプリケーションに組み込んで HTTP API の認可、応答の保護、監査を行う TypeScript ライブラリです。ホストが本人と所属を確認し、資源契約から生成した項目の分類とポリシーを使って、行と項目ごとに許可を判定します。

**[AccessKit 0.1.1 Developer Preview](docs/release-notes/0.1.1.md)** は、[13パッケージ](release/preview.json)を npm の `@accesskit-js` スコープで配布する評価版です。公開後は `npm install @accesskit-js/gateway@0.1.1` のように版を指定してください。安定 API や本番環境での動作は保証しません。[旧ソース版 v0.1.0](https://github.com/TommyKammy/AccessKit/releases/tag/v0.1.0) は従来のタグで参照できます。

## Quickstart

[連絡先の読取例](docs/quickstart.md)で、項目のマスクと別テナントの拒否を確認できます。Node.js 26.13.0、pnpm 12.23.0、tar を使い、リポジトリのルートで実行します。Docker と DB は不要です。外部依存の初回取得には公式 npm レジストリへの接続が必要です。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run quickstart
```

製品を梱包し、空のアプリに導入して実行します。成功すると次の結果と、例を編集して再実行するためのコマンドが表示されます。

```text
org-a {"email":"a***@example.test"}
org-b DENY
Quickstart OK
```

[Quickstart の詳細](docs/quickstart.md)にオフライン手順、設定ミスの再現、別ディレクトリへの再導入をまとめました。型・契約・配布試験と実サービスの起動手順は[開発・検証ガイド](docs/README.md)にあります。

## アプリに組み込む

[APIガイド](docs/api/README.md)に13パッケージ・20入口の使い分け、認証・認可の責任分担、Gatewayへの登録例をまとめました。Quickstart の作業先で `node scan.ts` を実行すると、自由文に含まれるメールの置換を確認できます。

## Ticket の動作を確認する

[Ticket HTTP API](docs/api/ticket.md)では、1件のチケットを読み、状態を更新して受領証を照会する例を示します。[参照ホスト](examples/reference-host/README.md)は合成データを使います。本人の Bearer 資格をホストが検証し、Gateway と `@accesskit-js/gateway/facade` が次の処理をつなぎます。

| 操作 | 確認できること |
|---|---|
| 詳細・一覧 | 担当、テナント、制限区分を確認し、開示を `id`、`title`、`status` に限定。一覧の続きでも権限を再確認 |
| PATCH | 更新項目と期待版を確認。更新、受領証、成功監査の配送記録を同じ取引で確定 |
| 受領証照会 | 確定応答を受け取れなくても、本人が操作 ID で結果を照会。同じ要求を再送しても二重に更新しない |

必須の検査が完了しなければ原文を返しません。Presidio の検証範囲は英語の合成例です。日本語・混在文の自由文検査、MCP、代理実行は初回の対象外です。

[保護の限界と障害時の動作](docs/security-guide.md)を組込み前に確認してください。問題を見つけた場合は、公開の場に詳細を書かず、[セキュリティ報告の案内](SECURITY.md)を参照してください。

## 次に読む資料

- [組込みの型と実装例](test/consumer/ticket-http.ts)と[公開 API の設計](docs/plan/v2-11/public-api.md)
- [開発・検証ガイド](docs/README.md)と[作業規約](AGENTS.md)
- [設計判断](docs/adr/README.md)と[初回リリース計画](docs/plan/first-release.md)
- [旧設計、比較結果、独立レビューの履歴](docs/history/README.md)

[MIT ライセンス](LICENSE) · [依存ライブラリの著作権と利用条件](NOTICE) · [候補 e323125 のnpm梱包検証用SBOM](docs/measurements/REL-14-e323125/distribution.cdx.json) · [候補のリリースノート](docs/release-notes/0.1.0.md)
