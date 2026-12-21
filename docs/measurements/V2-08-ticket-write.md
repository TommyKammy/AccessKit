# V2-08　Ticket更新と受領証照会の統合（2026-12-21 JST）

[ADR-063](../adr/ADR-063-integrated-ticket-contract.md)と[統合契約](../plan/v2-05/ticket-contract.md)に基づき、[V2-07](V2-07-ticket-list.md)の続きとして`PATCH /v1/tickets/{id}`と`GET /v1/operations/{id}`を実装した。対象は英語の合成データを使う本人のHTTP操作。SQLiteとPostgreSQLで[同じ19ケース](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/integration/ticket/write-cases.mjs)を実行した。

> この記録は初回候補 `1363edd` のもの。版競合・決定監査・操作ID単独の照会・SQLiteの並行処理・封印とCIの現行動作は[累積レビュー対応記録](V2-04-08-review-fixes.md)を参照。

## 確認した挙動

| 対応 | 事象 | 応答と永続化 |
|---|---|---|
| I03、I05 | 他担当2、制限行3、別テナント5、不存在6、役割取消。対象の期待版は不一致でも同じ | 404。業務更新・受領証・成功監査は0件 |
| I03、I05 | 本人担当1で版違い、内部メモ・所有者・追加状態・空変更・不正な件名・連絡先 | 版違いは409 `version_conflict`、入力違反は400。変更なし |
| I05、I06 | 変更対象の件名をホストの許可から外し、旧版を指定 | 版の照合に先立って404。拒否監査だけ1件。拒否記録の挿入を無視すると503、永続化0件 |
| I06、I07 | 本人担当1を更新。キー順を変えて再送、同じIDで別内容・別対象、他主体からの照会 | 初回200。版1から2、受領証1件と成功イベント1件。再送は同じ受領証と現在の本文・ETag。別内容と別対象は409 `operation_conflict`。他主体・他テナントと未知の照会は404 |
| I03、I07 | 許可の読込み後に役割取消、検査中に資格期限切れ | それぞれ404、401。業務行は版1のまま、受領証・成功監査は0件 |
| I03、I07 | 確定直後に制限行へ変更、または所属取消 | 制限行では200で受領証のみ、ETagなし。所属取消ではPATCHと照会が404。確定済みの更新・受領証・成功イベントは維持 |
| I06、L01、L02 | 更新後の必須検査で検出、障害、不正応答、300ms超過。受領証・成功イベントの挿入無視、受領証保存時の行変更 | 検出は404、障害・不整合は503。本文を非開示とし、更新・受領証・成功イベントを全取消 |
| I07 | 同一要求3件の並行送信、異なる変更の競合、COMMIT応答喪失 | 同一要求は同じ結果、別内容は一方だけ確定。DB確定直後に例外を注入すると初回503。本人照会と同じ要求の再送で元の受領証を取得し、更新も成功監査も1件 |
| I06 | 待受停止後の配送失敗と再送 | 業務行と受領証は維持。成功イベントも拒否イベントも同じIDで再送し、受領後は再送しない。読取判定も別経路で配送 |

## 実装と運用の境界

1. [統合ホスト](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/examples/reference-host/src/ticket-detail/host.mjs)のSQLiteは`createTicketWriteHost`、[PGホスト](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/integration/ticket/pg-host.mjs)は`writes: true`で明示的に有効化する。GatewayのBearer認証と共通の[Facade](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/packages/facade/src/write.ts)を使う。受領証照会は呼出元のテナント・主体に限定し、取得後に所属と資格を確認する。照会用のパスにはGatewayが受理する単一の正規パス要素を使う。パスにできない可視ASCIIの操作IDは、同じPATCHの再送で照合する。
2. [操作の照合](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/examples/reference-host/src/operation.mjs)は[ADR-041](../adr/ADR-041-operation-receipt-and-audit-outbox.md)の名前空間と既存の正規化関数を共有する。初回・取引内・取引前の拒否時に照合する。確定結果が不明な場合は自動で再更新せず、同じIDの照会または同内容の再送に委ねる。
3. [共通処理](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/examples/reference-host/src/ticket-detail/operations.mjs)は読取と書込の両scopeを要求する。合成ホストでは`tickets:write`に対する項目別の追加制限を設定できる。制限はgrantを狭める方向にのみ働く。生成済みのcatalogと`strict/1`で実体と項目を再確認し、変更列を`title`・`status`に限定する。更新行の全列と版を照合し、同じread権限・投影・必須検査・追加検査を通してから受領証と成功イベントを保存する。応答では現在の開示可否を再確認し、過去の本文を保存・再生しない。
4. [SQLite](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/examples/reference-host/src/ticket-detail/sqlite-operations.mjs)は専用接続で`BEGIN IMMEDIATE`を実行し、同一ホスト内の書込を直列化する。[PG](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/integration/ticket/pg-operations.mjs)はテナントごとのRLS下でポリシー、主体、対象行の順でロックする。主体行のロックにより異なる対象への同一操作IDも直列化する。テスト用PGロールにはロック待ち2秒・文実行4秒の期限を設定した。両方式とも検査中は書込ロックを保持する。運用負荷での待ち時間は未評価。
5. 成功イベントには変更値を含めず、操作ID、判定、変更項目名、確定版を記録する。成功outboxは既存のSQLite配送処理と`@accesskit/audit-kysely`を利用する。[決定監査](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/integration/ticket/decisions.mjs)は読取・一覧・項目拒否の行を独立して保存し、配送済みの印を別表に追記する。失敗時は同じイベントIDで次回に再試行する。少なくとも1回の配送を想定し、受信側でIDを重複排除する。試験ではローカルの受信先で再送を観測した。外部受信先の動作・常駐配送・滞留監視は未検証。

## 再現と回帰試験

ルートはNode 26.13.0、`v2/`はNode 22.12.0。両方でpnpm 12.23.0を使い、`pnpm install --offline --ignore-scripts --frozen-lockfile`とビルドを実施。外部依存・lockの変更なし。一時DB用の[PG追加DDL](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/integration/ticket/pg-write.sql)と[初期化手順](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/packages/plan-kysely/test/ticket-write-fixture.mjs)は合成環境専用。

```sh
node --test examples/reference-host/test/ticket-write.test.mjs
node packages/plan-kysely/test/run-postgres.mjs --run packages/plan-kysely/test/ticket-write.pg.mjs
bash integration/ticket/build.sh
bash integration/ticket/live-write.sh
bash integration/ticket/live-list.sh
bash integration/ticket/live.sh
bash comparison/v2-04/run.sh
```

| 実行条件 | 結果 |
|---|---|
| ルートで`AK_SEED=20261203 AK_RUNS=2000 pnpm test` | 型・生成物・境界と808件合格。新しいSQLite試験19件を含む。省略0 |
| 同条件で`pnpm run test:postgres`、`pnpm run package:check` | 一時PG 17で132件合格。新しい19件を含む。省略0。実tarball利用側の型・実行・依存検査合格 |
| [PGと実Presidio](https://github.com/TommyKammy/AccessKit/blob/1363edda36c66e79cf813571f35aafd2dc4897ef/integration/ticket/live-write.sh#L30-L50) | PERSON検出による取消、通常確定、analyzer停止中の取消、確定済み操作の受領証だけの再送が合格。分析4回、匿名化1回。詳細・一覧の実Presidio回帰も合格 |
| V2-04比較 | 元の19件で一致9件・差分10件、停止後3件を再現 |
| v2で`pnpm run typecheck`、`pnpm run test:unit`、`pnpm run package:check` | 5パッケージの境界・型、単体123件、Node・workerdで合格。単体集計で省略した1件は結合で実施 |
| v2で`python3 -B -m unittest discover -s test/scripts -p 'test_*.py'`、`pnpm run test:startup:matrix` | 準備確認5件、起動・再起動5条件で初回200 |
| v2で`pnpm exec tsx scripts/with-fixtures.ts test:live test:gate` | 一時PG 16と実Presidioで結合24件・Gate 7件合格。省略0。固定58件・生成2,000件 |
| 凍結パックの`shasum -a 256 -c MANIFEST.sha256` | 29件一致 |

v2は`AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000`を使用した。各IDのうち今回扱った合成Ticketの範囲に限る。

## 撤回と残る作業

新規受付を止め、進行中の取引と未確定の操作IDを照合し、受領証と両監査経路の未配送記録を保持する。旧経路へ自動転送しない。合成試験では待受を止めた後も配送を続け、最後に一時DBを破棄した。実データ移行、実ホストの観測、独立レビュー、構成・配布単位の整理、性能再判定、切替・公開は今回の範囲外。
