# REL-03　実tarballからの導入検証（2026-12-22 JST）

[REL-02](REL-02-boundaries.md) の `b23d606` を起点にした。[Quickstart](../quickstart.md) の完了条件は空の利用側への導入、読取例の実行、設定失敗と復旧の再現。製品の実装、公開入口、外部依存、lock、審査値は変更していない。初回のPresidio起動試験で期限超過があり、詳細を末尾に残す。

## 利用者の手順

macOS arm64、Node 26.13.0、pnpm 12.23.0、TypeScript 6.0.3。Git履歴・ビルド出力・導入済み依存を含まない展開先で、ガイドのオフライン用コマンドを実行した。外部依存は審査済みのキャッシュを使用。キャッシュが空のオンライン取得は今回の検証範囲外。

1. `pnpm install --offline --frozen-lockfile --ignore-scripts` と `pnpm run quickstart -- --offline` を実行。[配布検査](../../scripts/package-check.mjs)と同じ梱包・manifest検査、標準構成のlock審査と導入を使用。ワークスペース外の新規ディレクトリで [contact.ts](../../examples/quickstart/contact.ts) を厳格な NodeNext で型検査し、[run.mjs](../../examples/quickstart/run.mjs) を実行した。
2. `org-a {"email":"a***@example.test"}` と `org-b DENY` が出力された。内部メモとメール原文の出力はない。利用側で合成メールの先頭を変更し、マスク後の先頭だけが変わることと、元に戻して同じ結果になることを確認。
3. `node run.mjs --invalid-policy` は標準出力0バイト、標準エラー `POLICY_SETUP_FAILED`、終了コード1。通常の実行に戻すと2行を再現。認識しない引数の終了コード2も[回帰試験](../../test/scripts/quickstart.test.mjs)で確認した。
4. ガイドの再導入手順で新規ディレクトリへtarballと利用側の6ファイルだけをコピーし、再インストールと実行に成功。両方の直接依存の実体が各利用側にあり、13梱包と標準lockのSHA-256が配布試験と一致した。
5. 別コピーで標準lockテンプレートの末尾に改行を1つ加えた。Quickstartは審査値の不一致で導入前に停止し、成功表示や作業先を出さなかった。依存を配置せず例の2ファイルだけを起動すると `ERR_MODULE_NOT_FOUND` になった。

## 回帰検証

[利用側の検査](../../scripts/quickstart.mjs)を標準・PG付きの両方で他の試験ファイルを置く前に実行する。[集約処理](../../scripts/check-distribution.mjs)では片方でも `consumer.quickstart` が欠落または未成功なら拒否する。初回と文書追加後の展開でコードと依存は同一。

| AK_SEED / AK_RUNS | test | test:postgres | 同コマンドのGate | 生成HTTP | 更新確定 |
|---|---:|---:|---:|---:|---:|
| 20261203 / 2,000 | 928 | 179 | 4 | 2,000 | 52 |
| 20261220 / 500 | 928 | 179 | 4 | 2,000 | 67 |

- 使い捨てPostgreSQL 17.12 UTF8を使用。表の失敗・省略は0件。生成HTTPはGateの内数。
- `pnpm run package:check` の標準・PG付きでQuickstart、Gateway単独、Web 9単位、24 bundle、13製品・20入口・値128件・型229件が合格。PG付きでTicketとProjectの実HTTP・分類変更・配送を確認した。13梱包、利用側3構成のlockのSHA-256は[REL-02の記録](REL-02-boundaries.md)と全件一致。
- workspace SBOMの59コンポーネントと依存グラフは[REL-02](REL-02-workspace.cdx.json)と一致。旧資料、保証照合表、凍結29件の照合が合格。GitHub Actions、性能計測、実ホスト観測、公開は行っていない。

## 実Presidio

最初の実行では単体・PG・配布検査と別の展開先を使い並行実行した。`pnpm run test:presidio` はPython 6件に合格。新規起動と両サービス再起動2回で初回ページは157、127、113ms、一覧・詳細は各200。4条件目のAnalyzer単独再起動で、[最初の10件の保護処理](../../integration/presidio/startup.mjs)中に `DEADLINE_EXCEEDED` で拒否した。300msのページ期限を適用し、HTTP一覧・詳細の送信前に停止したため、この条件のHTTPステータスは未観測。Anonymizer単独再起動は未実行。原因は未確定。

中断後に残った `integration/presidio/live.mjs`、専用PGでの `integration/presidio/project.mjs`、`pnpm run test:ticket` を個別に実行して合格。検出・未検出各3、応答不正・期限・停止各2、監査8件、ProjectとTicketで停止時の取消、Ticketの再送・配送を確認した。

文書追加後の候補を新しい展開先に導入し、他の試験と重ならない状態で専用環境を新規作成して `pnpm run test:presidio` を通しで実行した。5条件すべてで初回一覧・詳細が200、ページは順に163、150、134、140、123ms。後続の実検査とProjectも合格。初回要求の再試行や期限変更は行っていない。この結果から先の失敗の原因や解消は判断できない。REL-03の導入手順は再現済み。公開候補では実サービス検証を引き続き必須とする。
