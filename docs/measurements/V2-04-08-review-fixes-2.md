# V2-04〜08 再レビューへの対応（2026-12-21 JST）

[3d54c9eのレビュー](../review/V2-04-08-3d54c9e.md)で指摘された5項目を、[統合契約](../plan/v2-05/ticket-contract.md)の合成Ticketで修正した。実装候補は `1dd89da`。以下は実装担当による回帰確認。独立再レビューと実ホストでの受入は別途行う。依存、lock、v2 workspace、凍結パックに変更はない。

[fa85a3eの再レビュー](../review/V2-04-08-fa85a3e.md)で追加した同期処理とロック待ちの条件は、[R-11・R-12の修正記録](V2-04-08-review-fixes-3.md)にまとめた。

## 変更と再現条件

| 指摘 | 修正と確認結果 |
|---|---|
| R-07・I04 | [一覧カーソル](https://github.com/TommyKammy/AccessKit/blob/1dd89dac62cdd0598592cd6756cdeaf35d617569/packages/plan-kysely/src/cursor.ts)の発行時刻と期限を、1回の`clock_timestamp()`から計算する。従来の5分上限試験を維持し、[PG試験](https://github.com/TommyKammy/AccessKit/blob/1dd89dac62cdd0598592cd6756cdeaf35d617569/packages/plan-kysely/test/ticket-http.pg.mjs)で20件の厳密な期間一致を追加。別の一時PGで100件発行し、100件とも5分との差が0マイクロ秒。丸め処理は加えていない |
| R-08・I03/I06 | [詳細ホスト](https://github.com/TommyKammy/AccessKit/blob/1dd89dac62cdd0598592cd6756cdeaf35d617569/examples/reference-host/src/ticket-detail/host.mjs)の許可監査を`finalCheck`に移した。[Facade](https://github.com/TommyKammy/AccessKit/blob/1dd89dac62cdd0598592cd6756cdeaf35d617569/packages/facade/src/read.ts)で省略可能な`recordRefusal`を追加し、拒否時にも監査の完了まで同時実行枠を保持する。中断時は進行中の同じ監査を待ち、二重記録を防ぐ。SQLiteで異なる21行のPATCHと別行のGETを重ねると、GETは5秒の締切で503。成功本文はなく、監査は`error`1件。キューを保留する[回帰試験](https://github.com/TommyKammy/AccessKit/blob/1dd89dac62cdd0598592cd6756cdeaf35d617569/examples/reference-host/test/ticket-write.test.mjs)でETagなしも確認。短時間の並行GETは200、資格期限切れは401 |
| R-09・I06 | [決定監査](https://github.com/TommyKammy/AccessKit/blob/1dd89dac62cdd0598592cd6756cdeaf35d617569/integration/ticket/decisions.mjs)の送信前に、DBでイベントごとの担当を確保する。SQLite・PGとも、先発の成功応答を保留して後発に一時失敗を設定した条件で、後発は`empty`、先発は`delivered`。送信は計1回。1時間進めても再送なし。[共通試験](https://github.com/TommyKammy/AccessKit/blob/1dd89dac62cdd0598592cd6756cdeaf35d617569/integration/ticket/write-cases.mjs)で先発が一時失敗の場合、同一IDで次回成功することも確認。以前の同時成功試験は送信前の排他と保存済み成功の再確認に分けた |
| R-10・I06 | 配送中はプロセスの生存を維持する1秒のタイマーを持ち、終了時に解除する。HTTP停止後、別のNodeプロセスで中断を無視する受信先に送信。終了コード0、`retry`1件と次回時刻を保存、リース残存なし。次回は同一IDで成功 |
| C-02・I06 | `dead`確定後の通知を非同期で開始し、完了を待たず次へ進む。両DBで通知を保留し、1,150ms後には後続配送が完了し`dead`は1件。後から通知が失敗しても配送状態は維持される |

## 配送の運用条件

- [SQLite](https://github.com/TommyKammy/AccessKit/blob/1dd89dac62cdd0598592cd6756cdeaf35d617569/examples/reference-host/src/ticket-detail/store.mjs)と[PG](https://github.com/TommyKammy/AccessKit/blob/1dd89dac62cdd0598592cd6756cdeaf35d617569/integration/ticket/pg-write.sql)の新規試験DBに`ticket_decision_leases`を追加。PGではテナントごとのRLSを適用し、[配送ロール](https://github.com/TommyKammy/AccessKit/blob/1dd89dac62cdd0598592cd6756cdeaf35d617569/packages/plan-kysely/test/ticket-write-fixture.mjs)にリースの取得・解放と担当トークン・期限の更新を許可した。試行履歴は追記のみ。既存DBの移行は行っていない。
- 取得と確定は短い別々の取引で行う。送信中は取引を保持しない。PGはREAD COMMITTEDで取得後に最新の試行番号も照合する。担当が停止した場合は5秒後に引継ぎ可能で、前のトークンは新担当の記録を上書きできない。複数の配送元では時計の同期を前提とする。送信後・保存前の停止などに備え、受信側の`eventId`による重複排除は引き続き必要。
- 通知は到達を保証しない。運用側は永続化した`dead`を照合する。外部の通知先と常駐監視は未導入。受領証に対応する成功outboxの配送方式は変えていない。

## 検証記録

macOS arm64、pnpm 12.23.0。両workspaceで`pnpm install --offline --ignore-scripts --frozen-lockfile`を使用。合成データ、使い捨てDB、ループバック通信に限定した。

| 対象 | 実行と結果 |
|---|---|
| ルート・Node 26.13.0 | `AK_SEED=20261203 AK_RUNS=2000`。`pnpm run test`で828件、`pnpm run test:postgres`でPG 17の146件が合格。省略0。更新系の個別実行はSQLite 35件、PG 32件。`pnpm run package:check`の利用側も合格 |
| 統合ホスト | `bash integration/ticket/build.sh`後、同ディレクトリの`live.sh`、`live-list.sh`、`live-write.sh`で実Presidioの詳細・一覧・更新が合格 |
| 統合前の比較 | `bash comparison/v2-04/run.sh`で19件中、一致9件、差分10件。停止後3件も再現 |
| v2・Node 22.12.0 | `AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000`。`pnpm run typecheck`合格、`pnpm run test:unit`は123件合格・集計上の省略1件。`pnpm run package:check`はNodeとworkerdで合格 |
| v2結合 | `python3 -B -m unittest discover -s test/scripts -p 'test_*.py'`で5件、`pnpm run test:startup:matrix`は5条件とも初回200。`pnpm exec tsx scripts/with-fixtures.ts test:live test:gate`で一時PG 16と実Presidioの結合24件、Gate 7件が合格。省略0。固定58件と生成2,000件 |
| 静的確認 | `git diff --check`、凍結パック29件のSHA-256、全障害注入リストの置換先を確認。障害注入の全通しは未実施 |

初回のルート試験は827件合格、1件失敗。R-07のSQL変更で[障害注入リスト](https://github.com/TommyKammy/AccessKit/blob/1dd89dac62cdd0598592cd6756cdeaf35d617569/scripts/faults/I3-04a.mjs)が旧構文を参照していた。異なる値のdigestを保存する障害の置換先を`INSERT … SELECT`に合わせ、全体試験を再実行した。上表は修正後の結果。

GitHub Actions、実ホスト観測、二重強制、切替・公開は未実施。[ADR-002](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/adr/ADR-002-pause-performance-tuning.md)に従い、性能追求とWeek 6の再判定は保留。従来のG3とNO-GO判定を維持する。
