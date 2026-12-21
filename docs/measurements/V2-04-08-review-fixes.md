# V2-04〜08 累積レビューへの対応（2026-12-21 JST）

[1363eddのレビュー](../review/V2-04-08-1363edd.md)を起点に、[ADR-063](../adr/ADR-063-integrated-ticket-contract.md)の合成Ticketで修正した。実装候補は `150f7e7`。依存、lock、v2 workspace、凍結パックは変更していない。以下は実装担当による回帰確認。候補の独立再レビューと実ホストの受入は別に扱う。

後続の[再レビュー](../review/V2-04-08-3d54c9e.md)と[追加修正・検証](V2-04-08-review-fixes-2.md)に、同時配送と要求締切を含む追加条件を記録した。

## 変更と確認方法

[共通のHTTP試験](https://github.com/TommyKammy/AccessKit/blob/150f7e788a421eeb11098a430cc6479e4a45b7e1/integration/ticket/write-cases.mjs)は、SQLiteと使い捨てのPostgreSQLで実行する。検査の保留・失敗と監査の受信結果は試験側で制御する。

| 指摘 | 対応と確認 |
|---|---|
| R-01・I03/I05/I07 | [更新処理](https://github.com/TommyKammy/AccessKit/blob/150f7e788a421eeb11098a430cc6479e4a45b7e1/examples/reference-host/src/ticket-detail/operations.mjs)で、ロック下の版競合だけを再判定の対象にした。元の資格と権限版を固定し、再判定時は更新しない。異なる操作IDの後発要求が初回読込を終えてから先発を確定し、200と409、版の増分・受領証・成功監査各1件を確認。制限行への変更は404。項目拒否は監査1件だけ |
| R-02・I06 | [決定監査](https://github.com/TommyKammy/AccessKit/blob/150f7e788a421eeb11098a430cc6479e4a45b7e1/integration/ticket/decisions.mjs)の各試行を追記し、再試行時刻まで後続を優先する。先頭の恒久拒否後に読取と項目拒否を配送。短期障害では同じIDを再利用し、上限到達後は自動配送を停止。確定済みの成功outboxとは独立 |
| R-03・I06 | 挿入件数1、または同じテナント・相関ID・試行番号の配送済み記録を確認する。挿入が無視されると`retry`を返す。復旧後の同一IDの再送、同時の確認が1件にまとまることを確認 |
| R-04・I07 | [照会契約](../plan/v2-05/ticket-contract.md)に固定パスのクエリを追加。例は`GET /v1/operations?operationId=job%3A100`。既存パスと同じ認証・可視性判定を使う。全可視ASCII、ドット、256文字、二重復号の防止、応答喪失、別主体・別テナント、追加・重複キーを確認。アクセスログにクエリ値を残さないこと |
| R-05・I03/I06 | SQLiteは同一ホスト内でPATCHと詳細の最終決定監査を一つの非同期待ち行列に入れる。行版、権限、資格、期限と中断を待機後に確認。別行のGETが200で監査1件、待機中の資格失効時は401で本文なし。別プロセスのロック競合は対象外 |
| R-06・INV-10/11 | [Facade](https://github.com/TommyKammy/AccessKit/blob/150f7e788a421eeb11098a430cc6479e4a45b7e1/packages/facade/src/response.ts)が保護済みitemと検査済みのcursorまたは受領証から最終応答を組み立て、凍結した応答の同一性と長さを非公開のWeakMapに記録する。[Gateway](https://github.com/TommyKammy/AccessKit/blob/150f7e788a421eeb11098a430cc6479e4a45b7e1/packages/gateway/src/index.ts)は登録長を一度だけ取り出し、上限と実長・ETagを検査する。詳細・一覧・更新・再送・照会の本文が`JSON.parse`に渡らないこと、複製の改変が波及しないこと、包みを含む上限を確認。通常のbytesは従来のUTF-8とJSONの検査を維持 |
| C-01 | [比較用CI](https://github.com/TommyKammy/AccessKit/blob/150f7e788a421eeb11098a430cc6479e4a45b7e1/.github/workflows/reference-comparison.yml#L46-L55)で一時PG 17の固定digestを事前取得し、詳細・一覧・PATCHの実Presidio試験を順に実行する設定を追加 |

## 運用上の前提

- [SQLite](https://github.com/TommyKammy/AccessKit/blob/150f7e788a421eeb11098a430cc6479e4a45b7e1/examples/reference-host/src/ticket-detail/store.mjs)と[PG](https://github.com/TommyKammy/AccessKit/blob/150f7e788a421eeb11098a430cc6479e4a45b7e1/integration/ticket/pg-write.sql)の`ticket_decision_delivery`は新規の合成DB用。最新の試行が`retry`の場合だけ、期限以降に再送する。初回の待ちは0.5〜1秒、以降は指数的に延ばす。受信側の待機指定を含めて最大1時間。回数は保存できた試行に限る。
- 恒久拒否、保存された決定の形式異常、連続12回の失敗では`dead`を保持し、`audit_dead_letter`に分類と回数だけを出す。常駐処理や外部通知先は用意していない。運用時には`dead`行を照合し、原因を解消してから再配送を判断する。失敗や並行処理による重複は受信側で`eventId`を照合する。既存DBに適用する際は過去の配送済み記録を保全する移行が必要。
- 封印済み応答の受け渡しは[ADR-060](../adr/ADR-060-composed-routes-and-upstream.md)の信頼境界内に限定する。通常のホストは`@accesskit/gateway/route`を使わない。import検査に`integration`と`comparison`を追加した。プロセス内部の悪意あるコードを隔離する機構は含まない。

## 検証結果

macOS arm64、pnpm 12.23.0。両workspaceとも`pnpm install --offline --ignore-scripts --frozen-lockfile`で用意した。合成データ、ループバック、使い捨てDBのみを使用した。

| 区間 | 実行と結果 |
|---|---|
| ルート・Node 26.13.0 | `AK_SEED=20261203 AK_RUNS=2000`で`pnpm test`が822件、`pnpm run test:postgres`がPG 17で142件合格。省略0。うち更新系はSQLite 30件、PG 29件。`pnpm run package:check`で実tarballの利用側も合格 |
| 統合ホスト | `bash integration/ticket/build.sh`、同ディレクトリの`live.sh`、`live-list.sh`、`live-write.sh`が合格。実Presidioで通常、検出、停止、更新の取消、受領証だけの再送を確認 |
| 比較 | `bash comparison/v2-04/run.sh`で19件中一致9件、差分10件、停止後3件を再現。統合前の比較結果を維持 |
| v2・Node 22.12.0 | `AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000`。`pnpm run typecheck`、`pnpm run test:unit`で123件合格・集計上の省略1件、`pnpm run package:check`でNode・workerd合格 |
| v2結合 | `python3 -B -m unittest discover -s test/scripts -p 'test_*.py'`で5件、`pnpm run test:startup:matrix`で起動5条件とも初回200。`pnpm exec tsx scripts/with-fixtures.ts test:live test:gate`で一時PG 16・実Presidioの結合24件とGate 7件が合格、省略0。固定58件と生成2,000件 |
| 静的確認 | `git diff --check`、凍結パック29件のSHA-256、比較workflowのYAML・実行順・PGのdigest一致を確認。変更に伴いG1-02b/d/e・03c/dの既存障害注入スクリプトの置換箇所を追従し、150箇所の一意性を確認。障害注入の全通しは未実施 |

GitHub Actions、外部の監査受信先、実ホスト、二重強制、切替・公開は未実施。性能は[ADR-002](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/adr/ADR-002-pause-performance-tuning.md)に従い保留し、Week 6の判定は更新していない。
