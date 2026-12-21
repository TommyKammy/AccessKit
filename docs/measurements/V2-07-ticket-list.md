# V2-07　Ticket一覧の統合（2026-12-21 JST）

[ADR-063](../adr/ADR-063-integrated-ticket-contract.md)と[統合契約の期待表](../plan/v2-05/ticket-contract.md)に従い、[V2-06](V2-06-ticket-detail.md)の詳細取得に一覧を追加した。対象は英語の合成データを使うループバック専用の[PGホスト](https://github.com/TommyKammy/AccessKit/blob/33ba7693b65c1e98aac81b4586252bed8d87fc38/integration/ticket/pg-host.mjs)。`GET /v1/tickets`と`GET /v1/tickets/{id}`を同じDB、同じ認証、同じ権限版で照合した。

## 結果

| 対応 | 確認内容 | 結果 |
|---|---|---|
| I02、I04 | 本人担当の通常行1・4、他担当の所有行2、制限行3、別テナント5、不存在6。先頭と末尾には未割当、制限区分NULLも配置 | 詳細200は1・4のみ。`limit=1`の先頭は1とcursor、続きは4で終端。全件取得も1・4の順で、各項目のUTF-8本文は詳細と一致。DLPを呼んだのは返却する2行だけ |
| I02 | statusによる絞込み、上限と終端 | 既定20件、上限50件。51件は50件と1件。50件ちょうどなら続きなし。許可済みの0件は200と`{"items":[]}`。余分な条件・重複・範囲外は400 |
| I04 | 既存のcursor、他の主体、同一主体の権限版更新、操作・版・filter・sort・テナント変更、期限切れ | 権限があれば無効な継続は400 `invalid_cursor`。役割・scopeを失った場合はcursorを検索せず403。旧セッション、代理、HTTP対象外、資格失効は401 |
| I10 | 固定検査による拒否、2件目での検出・障害・不正応答・期限超過、確認中の行変更、先読み行の非表示化、前方への行追加 | 503で許可本文と新しいcursorは0件。検査中に資格を失うと401、所属・scope・有効なポリシーを失うと403。本文には公開コードと相関IDのみ |
| I10 | 監査記録またはcursorの挿入を無視するトリガー、監査挿入時の並行した制限区分変更 | 503。許可記録とcursorが両方とも残らない。監査復旧後の再要求では各1件 |

## 実装と確認の境界

- [共通ホスト](https://github.com/TommyKammy/AccessKit/blob/33ba7693b65c1e98aac81b4586252bed8d87fc38/examples/reference-host/src/ticket-detail/host.mjs)はGatewayでBearerを検証し、主体・所属・権限をホストで解決する。`read_scope`は`tickets:read`の有無。JWTのscopeで補わない。`org-a`の契約を使い、有効なhumanのagentに限る。新しいPGホストに旧セッションの入口はない。従来の比較用ホストとV2-06の詳細専用SQLiteは別に維持する。
- [一覧Facade](https://github.com/TommyKammy/AccessKit/blob/33ba7693b65c1e98aac81b4586252bed8d87fc38/packages/facade/src/list.ts)は`planAccess`で全候補が開示するstatusと保護後の表示項目を確認する。PGの`pageOf`がテナント・必要属性・必須拒否・担当者・filterをID昇順と件数制限の前に適用する。先読み1件を含め実体で再認可し、行の重複・順序・ID・statusの不一致も拒否する。
- `listPresenterOf`でページごとに検査予算を共有し、詳細と同じ投影・固定検査・封印を通す。件名は追加検査を300msで打ち切る。Facadeは封印済み項目のコピーと固定の区切り、形式を確認したcursorだけで応答を構成する。Gatewayは[ADR-059](../adr/ADR-059-hono-gateway.md)のサイズ・UTF-8・JSON妥当性検査を維持し、検査したbytesを再直列化せず`no-store`で送る。
- [専用DDL](https://github.com/TommyKammy/AccessKit/blob/33ba7693b65c1e98aac81b4586252bed8d87fc38/integration/ticket/pg-schema.sql)は新しい一時DB用。アプリ用ロールを所有者から分け、テナント別テーブルにRLSを強制する。DLP中は取引を保持しない。確定時に先読みを含むID・版を再取得する。続きの保存と要求ごとの判定監査を同じ取引で行い、挿入後も保存内容、ページ、権限、資格を再確認する。入力の継続が途中で期限切れになった場合も新しい続きは返さない。
- サーバー側cursorは5分以内。主体・テナント・資源・操作・ポリシーのdigestと版、権限版、契約版、catalogのdigestと版、チャネル、filter、sort、位置に束縛する。保存するhandleはダイジェストのみ。各要求で改めて照合するため、複数要求にまたがるDBスナップショットは保証しない。決定監査は送達完了を示さない。

## 再現と回帰試験

ルートはNode 26.13.0、`v2/`はNode 22.12.0。各workspaceでpnpm 12.23.0を使い、固定lockのまま`pnpm install --offline --ignore-scripts --frozen-lockfile`とビルドを行う。新しい外部依存はない。次のコマンドはルートで実行する。

```sh
bash integration/ticket/build.sh
node packages/plan-kysely/test/run-postgres.mjs --run packages/plan-kysely/test/ticket-http.pg.mjs
bash integration/ticket/live-list.sh
bash integration/ticket/live.sh
bash comparison/v2-04/run.sh
```

[実HTTPと一時PG 17の試験](https://github.com/TommyKammy/AccessKit/blob/33ba7693b65c1e98aac81b4586252bed8d87fc38/packages/plan-kysely/test/ticket-http.pg.mjs)は22件。検査器の応答と競合の時点を制御した。[実Presidioの試験](https://github.com/TommyKammy/AccessKit/blob/33ba7693b65c1e98aac81b4586252bed8d87fc38/integration/ticket/live-list.sh#L33-L49)では英語のPERSON検出を使い、通常2件の200、2件目で検出した場合の503、analyzer停止時の503を確認した。分析5回、匿名化1回、決定記録は許可1件・エラー2件。詳細の実Presidio試験も通常、検出、制限行、停止の4件を再確認した。

| 実行条件 | 結果 |
|---|---|
| ルートで `AK_SEED=20261203 AK_RUNS=2000 pnpm test` | 型、生成物、依存境界、788件合格。省略0。従来の詳細・cursorと一覧Facadeの不整合試験を含む |
| 同条件で `pnpm run test:postgres` | 使い捨てPG 17で113件合格。省略0。上記22件を含む |
| 同条件で `pnpm run package:check` | 実tarballの利用側で一覧の登録、空ページの応答、公開API、型、依存範囲を確認 |
| V2-04の再実行 | 19件中一致9件・差分10件、停止後3件を再現。元の比較対象は変更していない |
| v2で `pnpm run typecheck`、`pnpm run test:unit`、`pnpm run package:check` | 5パッケージの境界・型、単体123件、Node・workerdで合格。単体集計で省略した1件は結合で実行 |
| v2で `python3 -B -m unittest discover -s test/scripts -p 'test_*.py'`、`pnpm run test:startup:matrix` | 準備確認5件、起動・再起動5条件で初回200 |
| v2で `pnpm exec tsx scripts/with-fixtures.ts test:live test:gate` | 専用PG 16と実Presidioで結合24件・Gate 7件合格。省略0。固定58件と生成2,000件 |
| 凍結した計画の `shasum -a 256 -c MANIFEST.sha256` | 29件一致 |

v2は`AK_SEED=20261220 AK_RUNS=500 AK_GATE_RUNS=2000`を使用。旧比較、v2単独試験、統合ホストの結果は別集計。I02・I04・I10のうち一覧に関する確認に限る。

## 残る範囲と撤回

V2-08でPATCH・受領証照会、成功イベントと決定監査の分離、配送と再送を扱う。外部監査配送、実ホスト観測、日本語・混在文、独立レビュー、性能の再評価、Week 6の再判定、切替・公開は今回の検証に含めていない。

撤回時は統合ホストの待受を閉じてからアプリ用接続を終了する。旧セッション一覧への転送や旧cursorの変換は行わない。テスト用DBは試験終了時に破棄する。

## PR #105 追加確認　一覧の要求期限（I04・I10）

[レビュー指摘](https://github.com/TommyKammy/AccessKit/pull/105#discussion_r4997478436)を受け、合成Ticketの実HTTPと一時PG 17で、Gatewayの単調時計だけを5,000msに進めた。対象は追加検査中、カーソル発行前のページ再取得中、監査挿入後の最終権限確認中の3時点。修正前の `fcf15fd` では毎回503でもカーソルと判定記録が各1件残った。

一覧Facadeからホストに同じ期限判定を渡し、ページ再取得後と取引コールバック終了直前に確認する。修正後は3件とも503で、カーソルと判定記録は各0件。前の2件はカーソルを挿入せず、最後の1件では挿入済みの両方を取り消した。空ページでもタイマー発火前の期限切れをFacadeが検知し、`finish(503)` を呼ぶ。COMMIT開始後の応答期限切れによる確定済み記録の取消は保証しない。

対象試験はルートでビルド後、次のコマンドで再現できる。

```sh
node --test --test-name-pattern='listRoute' packages/facade/test/read.test.mjs
node packages/plan-kysely/test/run-postgres.mjs --run --test --test-name-pattern='list deadline' packages/plan-kysely/test/ticket-http.pg.mjs
```
