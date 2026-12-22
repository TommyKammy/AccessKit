# REL-04　利用者向けAPIガイドの検証（2026-12-22 JST）

[REL-03](REL-03-quickstart.md) の `6ed7708` を起点にした。[APIガイド](../api/README.md)でホストの責任と組込み方を、[Ticket HTTP API](../api/ticket.md)でクライアントの操作と結果不明時の扱いを説明する。製品コード、API、依存、lock、審査値に変更はない。報告窓口を含むセキュリティ文書はREL-05で扱う。

## 記載内容と実装の照合

| 対象 | 確認方法と結果 |
|---|---|
| 13製品・20入口 | [回帰試験](../../test/scripts/api-guide.test.mjs)で入口の不足・重複、掲載した関数と型を[固定一覧](../../test/consumer/public-surface.json)に照らした。一覧を実tarballの値128件・型229件と照合した。 |
| 2つのTypeScript例 | 文書中のコードが[自由文検査](../../examples/quickstart/scan.ts)と[5経路の登録](../../test/consumer/ticket-http.ts)のソースに一致。標準とPG付きの利用側で厳格なNodeNextの型検査と実行を確認した。文書からコードは実行しない。 |
| Quickstart | オフライン手順と再導入手順でそれぞれ `node scan.ts` を実行。どちらも `Contact [MASK]` だけを出力した。ソースと導入済み依存を持たない別ディレクトリでも元の読取例が動作した。 |
| Ticket | [利用側の実HTTP試験](../../test/consumer/ticket.mjs)で詳細・一覧・PATCH要求・更新結果の4つのJSON例を照合した。要求と期待値は試験側で独立に指定した。確定時刻は双方がUTCのISO表記であることを確認し、時刻の値だけを比較対象から外した。 |
| 回復と拒否 | ETag、no-store、両形式の受領証照会、同一要求の再送、400、404、409の操作衝突と版衝突を確認した。受領証と成功配送は各1件、項目拒否の監査は1件。配布試験は合成資格で実際にJWTを検証し、追加の自由文検査器と監査受信先には試験用実装を使った。 |

別の展開先でガイドの関数名を存在しない名前に変更し、コード例の合成文字列を変えたところ、対応する試験が両方失敗した。受領証の版だけを変更したJSON例は、PG付き配布試験で実際の応答との差を検出した。これらは意図した不一致で、製品や正しい期待値には変更を加えていない。

## 回帰検証

macOS arm64、Node 26.13.0、pnpm 12.23.0、TypeScript 6.0.3、使い捨てPostgreSQL 17.12 UTF8。各系列を別々の空の展開先で `pnpm install --offline --frozen-lockfile --ignore-scripts` から実行した。

| AK_SEED / AK_RUNS | test | test:postgres | 同コマンドのGate | 生成HTTP | 更新確定 |
|---|---:|---:|---:|---:|---:|
| 20261203 / 2,000 | 930 | 179 | 4 | 2,000 | 52 |
| 20261220 / 500 | 930 | 179 | 4 | 2,000 | 67 |

表の失敗・省略は0件。生成HTTPはGateの内数。実サービスとPGの展開後に加えた文書・例・検証用の変更は、単体・配布試験とQuickstartで確認した。実サービス・PGの実装、試験と依存は変更していない。

- `pnpm run test:presidio` と `pnpm run test:ticket` を他の重い試験と分けて実行。新規起動、両サービス再起動2回、Analyzer単独、Anonymizer単独の初回ページは順に176、140、129、110、132ms。すべての初回一覧・詳細が200。実検査、停止時の取消、Ticketの再送と配送も合格した。REL-03で記録した期限超過の原因や解消は判定していない。
- `pnpm run package:check` の標準・PG付きでGateway単体、Web 9単位、24 bundle、TicketとProjectが合格。13梱包と3構成の利用側lockのSHA-256は[REL-02の記録](REL-02-boundaries.md)と全件一致した。生成したworkspace SBOMの59コンポーネントと依存グラフも[REL-02](REL-02-workspace.cdx.json)と一致した。
- 旧資料、保証照合表、凍結29件の照合が合格。外部レジストリの新規取得、GitHub Actions、性能計測、実ホスト観測、公開は行っていない。
