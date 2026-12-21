# V2-04〜08　R-13　PATCHの要求締切（2026-12-21 JST）

[556bc34のレビュー](../review/V2-04-08-556bc34.md)に対する実装担当の検証記録。実装候補は `c491aef`。対象は[統合契約](../plan/v2-05/ticket-contract.md)のI03・I06・I07。依存、lock、DDL、v2 workspace、凍結パックに変更はない。

## 修正

- [書込Facade](https://github.com/TommyKammy/AccessKit/blob/c491aefdc679becf183478e890e1c0a907c9c692/packages/facade/src/write.ts)がGatewayで認証前に作った`deadlineExpired`を`prepare`に渡す。再判定でも同じ関数を使う。汎用の`WriteRequest`では省略可能とし、単調時計を設定した[統合Ticketホスト](https://github.com/TommyKammy/AccessKit/blob/c491aefdc679becf183478e890e1c0a907c9c692/examples/reference-host/src/ticket-detail/operations.mjs)のPATCHでは必須とした。クライアントの入力形式は変えていない。
- [SQLite](https://github.com/TommyKammy/AccessKit/blob/c491aefdc679becf183478e890e1c0a907c9c692/examples/reference-host/src/ticket-detail/sqlite-operations.mjs)は先行処理が終わった直後、書込接続を開く前に期限を確認する。[PG](https://github.com/TommyKammy/AccessKit/blob/c491aefdc679becf183478e890e1c0a907c9c692/integration/ticket/pg-operations.mjs)では取引内でロックを取る前に確認する。両DBで主体・行のロック取得後、更新前、更新後の検査と再確認、COMMITに進む直前まで同じ期限・中断・資格の判定を使う。
- 最後の確認を通過するまでは、期限切れを検出したら処理を中止し、未確定の業務更新・受領証・成功監査を取り消す。COMMITに進んだ後は結果が不明のこともある。HTTP 503だけで未更新とは判断せず、本人の受領証照会か同一操作IDでの再送で照合する。同期処理中の応答遅延や、DBへのCOMMIT送信後の完了時刻までは制御しない。

## 回帰試験

[SQLite・PGの共通試験](https://github.com/TommyKammy/AccessKit/blob/c491aefdc679becf183478e890e1c0a907c9c692/integration/ticket/write-cases.mjs)に9件を追加。処理の修正前にSQLiteで2件、PGで3件の失敗を確認し、修正後は9件とも合格した。資格を有効に保ち、単調時計だけを進めた。[Facade試験](https://github.com/TommyKammy/AccessKit/blob/c491aefdc679becf183478e890e1c0a907c9c692/packages/facade/test/write.test.mjs)でも再判定の前後で締切を共有し、タイマーの中断を待たず503になることを確認した。

| 条件 | 修正後 |
|---|---|
| SQLiteでキュー待ち中に5,000ms | 503、更新後検査0回、版1、受領証・成功監査0件、照会404 |
| PGで行ロック取得時に5,000ms | 503、UPDATE 0回、版1、受領証・成功監査0件、照会404 |
| PGで受領証の挿入直後に5,000ms | UPDATEは1回実行された後に全取消。503、版1、受領証・成功監査0件、照会404 |
| 両DBで更新後の検査中に4,999msまたは5,000ms | 4,999msは200で確定。5,000msは503で全取消。次の同一操作IDの要求で初めて確定し、版2、受領証・成功監査各1件 |
| 両DBでCOMMIT完了直後に5,000ms | 503、版2、照会200。再送しても同じ受領証で、業務更新・成功監査は各1件 |

## 追加の実HTTP確認

1. SQLiteで前回の待ち行列の条件を再現。4,890msの非同期待ちに210msの同期待ちを加えた2回と、最後も非同期にした対照1回はすべて503。取引コールバックと更新後の追加検査は呼ばれず、本文は`code, correlationId`だけでETagなし。版1・未更新、受領証・成功監査0件、照会404だった。
2. 21行の同時PATCHでは、20件目の検査を245ms同期で待たせた。200が18件、503が3件、更新・受領証・成功監査は各19件。取引完了時刻も記録した再実行では、503のうち2件は未確定のまま終了し、1件はクライアントの送信開始から約4,882msで確定済みだった。
3. 一時PG 17の別接続で対象行をロックし、実際にPATCHがロック待ちになったことを確認してから試験時計を進めた。4,999msで解放した場合は200、版2、照会200。5,000msの場合は503、UPDATE 0回、版1、受領証・成功監査0件、照会404。ロック待ち自体は実DBで発生させ、経過時間の境界は試験時計で制御した。

## 全体検証

macOS arm64、pnpm 12.23.0。両workspaceで`pnpm install --offline --ignore-scripts --frozen-lockfile`を使用。合成データ、ループバック、使い捨てDBに限定した。

| 対象 | 実行と結果 |
|---|---|
| ルート・Node 26.13.0 | `AK_SEED=20261203 AK_RUNS=2000`。`pnpm run test`が836件、`pnpm run test:postgres`がPG 17で154件合格。ともに省略0。`pnpm run package:check`で利用側も合格 |
| 統合ホスト | `bash integration/ticket/build.sh`の後、同ディレクトリの`live.sh`・`live-list.sh`・`live-write.sh`で実Presidioの詳細・一覧・更新に合格 |
| 統合前の比較 | `bash comparison/v2-04/run.sh`で19件中一致9件、差分10件。停止後3件を再現 |
| v2・Node 22.12.0 | `AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000`。`pnpm run typecheck`合格、`pnpm run test:unit`は123件合格・集計上の省略1件。`pnpm run package:check`でNode・workerd合格 |
| v2結合 | Pythonのスクリプト試験5件合格。`pnpm run test:startup:matrix`の5条件は初回200。`pnpm exec tsx scripts/with-fixtures.ts test:live test:gate`で一時PG 16・実Presidioの結合24件とGate 7件が合格、省略0。固定58件と生成2,000件 |
| 静的確認 | `git diff --check`、凍結パック29件のSHA-256照合と障害注入リストの置換箇所の確認に合格 |

独立再レビュー、障害注入の全実行、GitHub Actions、外部監査受信先、実ホスト観測・切替・公開は未実施。時間を使った検証は締切の機能試験に限定し、[ADR-002](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/v2/docs/adr/ADR-002-pause-performance-tuning.md)に従い性能追求とWeek 6の再判定は保留した。
