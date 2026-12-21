# V2-11　公開API案の利用側検証（2026-12-21 JST）

[ADR-065](../adr/ADR-065-unified-architecture.md)の採択記録 `f3041cb` を基点とした。[ADR-066案](../adr/ADR-066-public-api.md)に対する組込み確認。製品コード、manifest、依存lockは変更していない。

## 入口と型の照合

ルートの13パッケージをビルドし、各manifestの `exports` から `./package.json` を除いた22入口を列挙した。各 `types` が指す宣言ファイルの公開名をTypeScriptの `getExportsOfModule` で取得し、再export先を解決して値138件・型のみ231件を数えた。同名でも入口が違えば別に数える。[仕様案の第2節](../plan/v2-11/public-api.md)の現行22行と突き合わせ、表の関数62件・型102件について名前と区分が一致した。これは今回の設計時の照合で、全関数の挙動や将来の配布許可を検査したものではない。

## 利用側の試験

[配布検査](../../scripts/package-check.mjs)で一時的な利用側プロジェクトに開発用tarballを導入する。[組込み例](../../test/consumer/ticket-http.ts)は公開名だけをimportし、`strict`、`exactOptionalPropertyTypes`、`noUncheckedIndexedAccess` を有効、`skipLibCheck` を無効にして型検査する。[実行試験](../../test/consumer/app.mjs)で依存が利用側に解決されることを確認し、同じ組込み例に合成の認証・ホスト処理を注入した。

| 新規の確認 | 結果 |
|---|---|
| 本人確認とルーティング | 資格なしの一覧は401。署名済みの合成資格で詳細と更新の未登録対象は404、一覧は200で空の `items` で `nextCursor` なし |
| 期限 | 詳細・一覧・更新の `prepare` で `deadlineExpired()` が呼べ、3経路とも未超過。締切を越えた取引の取消はこの例では検査しない |
| 受領証 | パスとクエリの2形式で同一の7項目を200で取得。`visible()` が偽なら両形式とも404、`not_found` と相関IDだけ。成功・拒否とも `no-store` |

組込み例は経路登録を実証する。詳細・更新の成功応答は従来の利用側ケースで確認した。新規の合成ホストは本人の全条件、実データの投影、DLP、取引、監査配送を実装していない。V2-14以降の定義器や統合後の封印・内部API除外は未検証である。

## 回帰確認

macOS arm64、pnpm 12.23.0。両workspaceで `pnpm install --offline --frozen-lockfile --ignore-scripts` を実施した。

| 対象 | コマンド | 結果 |
|---|---|---|
| ルート、Node 26.13.0 | `AK_SEED=20261203 AK_RUNS=2000 pnpm run test` | 型・生成物・境界検査と837件合格、省略0 |
| ルート | `pnpm run package:check` | 13パッケージの梱包、利用側の実行・型検査、25件のbundle検査に合格。新規の確認はこのコマンドに含む |
| v2、Node 22.12.0 | `pnpm run typecheck`、`AK_SEED=20261220 AK_RUNS=500 pnpm run test:unit` | 境界・型検査と123件合格。集計上の省略1件。実PGの行集合同値試験と、実PGのoutbox・実Presidioの各suiteは未実施 |
| v2 | `pnpm run package:check` | 5パッケージの梱包とNode・workerd利用側検査に合格 |
| 凍結パック | `docs/plan/v0.1/` で `shasum -a 256 -c MANIFEST.sha256` | 29件一致 |

実サービスを使うGate、性能測定、実ホスト観測、独立レビューは実施していない。Week 6の判定、公開可否、実ホスト導入の判断は変更しない。
