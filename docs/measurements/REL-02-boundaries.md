# REL-02　非公開tarballの公開境界の照合（2026-12-22 JST）

[REL-01](REL-01-distribution.md) の `6d72c31` を起点にした。**REL-02は未完了。公開候補に進めない。** [ADR-071](../adr/ADR-071-preview-export-boundaries.md)は提案中。製品のコード、manifest、依存とlockは変更していない。

## 配布物と利用側の照合

[公開API仕様 §2](../plan/v2-11/public-api.md)の推奨名と、非公開tarballに実在する全exportを区別する。[固定一覧](../../test/consumer/public-surface.json)は13パッケージの実態を記録した検査用の入力。ビルドで自動更新しない。各 `modules` は `dist/` 配下に梱包するJSと宣言の対で、内部実装を含む。外部から参照できるコードの入口は `entries` に限る。`./package.json` は各単位のメタデータとして別に検査する。

| 区分 | 入口数 | 実行時の名前と宣言上の値 | 宣言上の型 |
|---|---:|---:|---:|
| 初回予定 | 20 | 128 | 229 |
| 保留中の `@accesskit/audit/retraced` | 1 | 5 | 8 |
| 保留中の `@accesskit/dlp-detectors/offsets` | 1 | 3 | 0 |
| 現行の非公開tarball | 22 | 136 | 237 |

- [梱包検査](../../scripts/public-surface.mjs)は76組のJS・宣言、各単位のLICENSEとpackage.json、計178ファイルを照合。意図しないファイルの追加、重複、欠落を拒否する。
- [利用側](../../test/consumer/app.mjs)で各入口を実際にimportし、列挙した名前を照合。NodeNextで解決した導入先の宣言に対してTypeScriptで全export、型と値を別々に照合する。[回帰試験](../../test/scripts/public-surface.test.mjs)は公開API表の関数と主な型、定義用3関数が一覧に存在することも確認する。
- 別の展開先でcontractのビルド出力に `testing.js`、追加の型、追加の実行時exportを1つずつ加えて再梱包し、ファイル、宣言、実行の各検査がそれぞれ拒否した。許可済みファイルの任意のデータ内容をこの名前照合だけで判定することはできない。
- 補足調査として再梱包した13件のSHA-256を標準構成と照合し、178ファイルの内容も検査した。凍結fixture・参照ホストのfixtureとDDL計10ファイルの原文、代表的な合成ID、Ticket・Projectの表定義、試験用封印名の一致はなかった。変形された任意の断片を網羅する検査ではない。
- [Secretlint](../../packages/dlp-secretlint/src/port.ts)は範囲検査のためにoffsetsを読み込む。Retracedの実結合は[ADR-048](../adr/ADR-048-retraced-real-integration.md)で保留中。依存変更前に[ADR-066 §3](../adr/ADR-066-public-api.md)の判断が必要。2入口の除外後に一覧、利用側lockとSBOMを見直し、再検証する。

## ローカル検証

macOS arm64、Node 26.13.0、pnpm 12.23.0、使い捨てPostgreSQL 17.12。別々の空の展開先に `pnpm install --offline --frozen-lockfile --ignore-scripts` で導入した。

- `pnpm run package:check` の標準・PG付き両構成が合格。Gateway単体、Web、25 bundle、PG付きのTicket・Projectも確認。[照合処理](../../scripts/check-distribution.mjs)で両構成の集計と審査値、共通のGateway用lockとアーカイブの一致を確認した。13梱包と3構成のlockのSHA-256は[REL-01の記録](REL-01-distribution.md)と全件一致した。
- `pnpm run test:presidio` と `pnpm run test:ticket` が合格。実Presidioの起動・再起動5条件で初回の一覧、詳細がすべて200。ProjectとTicketで停止時の取消、Ticketで再送・配送を確認。
- `pnpm run sbom:workspace` の59コンポーネントと依存グラフは[REL-01の記録](REL-01-workspace.cdx.json)と一致。
- 旧資料、保証照合表、凍結29件の照合が合格。外部レジストリの再審査、性能計測、実ホスト観測、公開は行っていない。

| AK_SEED / AK_RUNS | test | test:postgres | 同コマンドのGate | 生成HTTP | 更新確定 |
|---|---:|---:|---:|---:|---:|
| 20261203 / 2,000 | 924 | 179 | 4 | 2,000 | 52 |
| 20261220 / 500 | 924 | 179 | 4 | 2,000 | 67 |

両系列の失敗・省略は0件。生成HTTPはGateの内数。検査結果は現行の非公開構成に限る。
