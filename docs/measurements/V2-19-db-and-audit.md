# V2-19　DBと監査の検証（2026-12-21 JST）

V2-18の `d7fa40a` を基点として、[取引と監査配送の復旧手順](../plan/v2-19/db-and-audit.md)を合成Ticketで確認した。対象はINV-03・08・11・12・14・15・16、I03・05〜07、L01〜02。公開関数の型、HTTP形式、依存とlockに変更はない。

## 変更前に再現した事象

| 条件 | 変更前 | 変更後 |
|---|---|---|
| PostgreSQLのトリガーが監査INSERTを0件で終える | `enqueueAuditEvent` がイベントIDを返した。Ticketでは別途、受領証の外部キーが通常の欠落を検出していた | [監査ライブラリ](https://github.com/TommyKammy/AccessKit/blob/5fc10a641883fd63e54f117d3f2c2b2049d69591/packages/audit-kysely/src/index.ts)が挿入件数1件を必須にした。受領証に依存しない[実DB試験](https://github.com/TommyKammy/AccessKit/blob/5fc10a641883fd63e54f117d3f2c2b2049d69591/packages/plan-kysely/test/outbox.pg.mjs)で、同じ取引の先行INSERTも取り消した。[単体試験](https://github.com/TommyKammy/AccessKit/blob/5fc10a641883fd63e54f117d3f2c2b2049d69591/packages/audit-kysely/test/outbox.test.mjs)で件数0・2・不明を拒否 |
| 受領証INSERT時に版を変更 | 更新時の応答が200になり、保存済みの版と一致しなかった | [取引内で受領証を再取得](https://github.com/TommyKammy/AccessKit/blob/5fc10a641883fd63e54f117d3f2c2b2049d69591/integration/ticket/pg-operations.mjs)し、全項目を照合。不一致は503、行版1を保持、受領証と成功outboxは各0件。障害解除後に同じ操作IDで成功 |
| 行ロック取得の応答をホストに渡す前に別接続で資格を失効 | 最終的な確定は防げたが、UPDATEが1回実行された | ロック取得直後にも期限と資格を確認。401、UPDATEと追加検査は各0回 |

## 復旧と同時実行

[PostgreSQLのTicket試験](https://github.com/TommyKammy/AccessKit/blob/5fc10a641883fd63e54f117d3f2c2b2049d69591/packages/plan-kysely/test/ticket-write.pg.mjs)では、実HTTPと権限を分けた一時DBを使用した。[再起動処理](https://github.com/TommyKammy/AccessKit/blob/5fc10a641883fd63e54f117d3f2c2b2049d69591/packages/plan-kysely/test/ticket-write-fixture.mjs)ではHTTPサーバーとアプリ・配送用接続プールを閉じ、新しいインスタンスで同じDBに接続した。再初期化や再シードは行っていない。観測と障害注入用の所有者接続は維持した。

- **所属取消と更新の競合**　別取引が主体行を保持し、PATCHがそのロックを待つことを `pg_locks` で確認した。取消を先に確定すると404、UPDATEと追加検査は各0回。
- **クライアント切断**　UPDATE後の追加検査中に実HTTPを中断。検査の時間切れより先に取消信号が届いた。別接続で行ロックを再取得し、行版1・受領証0件・成功outbox 0件を確認した。同じ操作IDでの再試行後は行版2・各1件。
- **確定応答の喪失**　実COMMIT成功直後にドライバからの応答喪失を模擬した。503の後も行版2、受領証と成功outboxは各1件。再起動後の受領証照会と同内容の再送で同じ受領証を返し、内容違いは409。UPDATEは通算1回。未配送イベントが変化せず、配送後の再起動では再送0件。
- **受信済み・配送記録なし**　合成受信側でイベントIDを一意に記録した後、配送済みUPDATEをDBトリガーで失敗させた。再起動直後のリース中は送信せず、DB時計で5秒のリース失効を確認してから再送した。送信2回、同じイベントID、受信側の保存1件。配送済みの記録とリース解除を照合した。
- **再試行と最終失敗**　項目拒否の決定は次回予定時刻の直前には送らず、予定時刻に同じIDで配送した。時刻はこの試験で注入した。成功監査の恒久拒否は `dead_at` と理由コードを保持したまま、後続イベントを配送できた。決定側の試行は `retry` と `delivered` の順で2件。
- **記録の保全**　受領証・決定監査・決定配送の試行に対するUPDATE、DELETE、TRUNCATEを[合成DDL](https://github.com/TommyKammy/AccessKit/blob/5fc10a641883fd63e54f117d3f2c2b2049d69591/integration/ticket/pg-write.sql)で拒否した。配送側は成功outboxの保護トリガーまたは決定配送表のRLSが無効なら起動しない。両方を復旧すると保存された未配送イベントを初回の試行で配送した。

[共通シナリオ](https://github.com/TommyKammy/AccessKit/blob/5fc10a641883fd63e54f117d3f2c2b2049d69591/integration/ticket/write-cases.mjs)で確認している更新期限の境界、受領証保存後の期限超過、確定直後の失効、拒否監査の失敗、並行再送も再実行した。

## 再現と結果

macOS arm64、Node 26.13.0、pnpm 12.23.0、PostgreSQL 17.12。`git archive` で旧 `v2/` を除外したコピーを使い、`pnpm install --offline --ignore-scripts --frozen-lockfile` を実行した。DBと実Presidioは専用の使い捨て環境、HTTPはループバックだけを使用した。

| コマンド | 結果 |
|---|---|
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test` | 型・生成・依存境界と883件合格、省略0 |
| `pnpm run package:check` | 13 tarball、利用側の実行・型検査、25 bundle合格 |
| `AK_SEED=20261203 AK_RUNS=2000 pnpm run test:postgres` | 176件合格、省略0。V2-19の追加10件を含む |
| `pnpm run test:presidio` | 起動5条件で一覧と詳細は全て200。検出・陰性各3件、応答不正・期限超過・実停止各2件、監査8件が一致 |
| `integration/ticket/` の `build.sh`、`live.sh`、`live-list.sh`、`live-write.sh` | 生成物照合、実サービス3経路に合格 |

[実PresidioとPATCH](https://github.com/TommyKammy/AccessKit/blob/5fc10a641883fd63e54f117d3f2c2b2049d69591/integration/ticket/live-write.sh#L18-L54)では、確定後にAnalyzerを止めた。次のPATCHは503で全取消。停止したままHTTPと接続プールを作り直し、最初の操作の照会と再送で同じ受領証だけを返した。行版2、成功outbox・受領証は各1件。合成受信側に配送後、さらに再起動して配送済みイベントが送られないことを確認した。

作業ツリーで実行した標準の `pnpm run bench` と `pnpm run bench:dlp` は各3回とも予算内だった。追加の性能追求は保留し、旧Week 6の判定は維持した。

凍結仕様29件のハッシュが一致した。旧workspaceはNode 22.12.0で型・配布検査、単体123件合格（集計上の省略1件）、専用PG 16と実Presidioのlive 24件・gate 7件合格（省略0）。旧経路の結果はルートに加算していない。

実DBサーバーの再起動、プロセスの強制終了、災害復旧、実ホストと外部監査サービスへの接続は検証に含めない。GitHub Actions、独立レビュー、公開は未実施。
