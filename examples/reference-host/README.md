# TicketとProjectの参照ホスト

[ADR-063のTicket契約](../../docs/plan/v2-05/ticket-contract.md)を本人のBearer認証で実行する非公開の例。4操作を通して確認する入口は [createPgTicketHost](src/ticket-detail/pg-host.mjs)。合成データを使い、HTTPはループバックだけで待ち受ける。

[第2資源のProject](../../docs/plan/v2-21/project.md)は [createPgProjectHost](src/project/host.mjs) から起動する。DBの表、許可条件、開示・更新項目はTicketと異なる。本人認証、認可した一覧、取引と再送は共通の処理を使う。

## 実行して確認する

リポジトリのルートでNode 26.13.0とpnpm 12.23.0を使う。最初の3コマンドはDocker不要。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run check:generated
pnpm run package:check
```

[配布検査](../../scripts/package-check.mjs)はworkspaceの外に作った利用環境に製品のtarballを導入し、TicketとProjectの生成物を作り直して保存版とバイト単位で比較する。生成スクリプトと資源定義を一時環境から取り除き、残った設定と製品の公開入口だけで契約を有効化する。

実HTTPを確認する場合はDockerで[CI](../../.github/workflows/ci.yml)と同じ固定イメージを用意する。次のコマンドは専用の一時PostgreSQLを作り、終了時に削除する。接続先の指定は不要。

```bash
docker pull postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9
pnpm run package:check -- --ticket-postgres
```

[利用例と試験](../../test/consumer/ticket.mjs)では、合成の署名鍵と実際のJWT検証器を使う。外部の追加検査と監査受信先は試験用。実Presidioの停止時の挙動は[別の連携試験](../../test/integration/live-write.sh)で確認する。

## Projectの分類変更

上記の `--ticket-postgres` 付きのコマンドで両資源を検証する。Projectは同じ一時クラスタの別DBで実行する。[試験](test/project-cases.mjs)では請求コードを保持したまま、分類を変更する。再送時の開示範囲、項目拒否の監査、権限取消と更新取消まで確認する。

- [定義](config/project-contract.mjs)を変更したら `pnpm run build:project` と `pnpm run check:generated` を実行する。保存版は `project/2`。旧分類の生成物は試験だけで使う。
- [初期化](db/project/schema.mjs)は空の合成DBの所有者が実行する。アプリ用と配送用の一般ログインを分ける。Ticketの表に上書きしない。
- `pnpm run test:presidio` で[Projectの実サービス連携](../../integration/presidio/project.mjs)も確認する。名称から人名を検出した場合と検査器を停止した場合は更新を取り消す。

## Ticketの組込みの順序

1. [資源定義](config/ticket-contract.mjs)と[管理者のcatalog](config/ticket-catalog.json)を照合する。変更時だけ `pnpm run build:ticket` で[内部用JSON](config/ticket-detail.generated.json)を再生成する。分類を含むファイル全体を公開しない。役割、条件属性、[ポリシー](config/ticket-policy.json)はホストが管理する。
2. [DB初期化](db/ticket/schema.mjs)は空の合成DBの所有者が行う。アプリ用と配送用に、所有者と異なる専用の一般ログインを2つ作る。どちらにもスーパーユーザー権限やRLSの迂回権限を与えない。`installTicketReads(owner, writer)` で[読取用の表](db/ticket/pg-schema.sql)とcursorを作る。更新も使う場合は `installTicketWrites(owner, writer, worker)` で成功outboxと[更新用の表](db/ticket/pg-write.sql)を追加する。各段階でDDLと権限設定を同一取引にまとめる。既存DBへの移行、再起動、障害復旧に初期化処理を使わない。
3. [ticketReadContract](src/ticket-detail/store.mjs)で版、catalog、ポリシー、[読取保護](config/ticket-read.profile.json)を確認する。合成DBの有効なポリシーとcatalogのダイジェスト、契約版、現在の所属とscopeを登録する。本人とテナントの対応は検証済みのprofile・issuer・subjectから解決する。
4. 初期化後にアプリ用のKysely接続を開く。`createPgTicketHost` に接続、本人の検証器、対応表、英語の合成データ用の追加検査器を渡し、更新と受領証照会には `writes: true` を指定する。[登録経路](src/ticket-detail/host.mjs)は固定検査と追加検査を通す。必須検査の異常時は本文を開示しない。
5. 配送用の別接続で [openTicketDelivery](src/ticket-detail/pg-delivery.mjs) を呼ぶ。送信の再試行と受信側の重複排除は[復旧手順](../../docs/plan/v2-19/db-and-audit.md)に従う。終了時はHTTPを閉じ、各接続プールを解放する。未配送記録は保持する。

| 操作 | HTTP | 合成試験での確認 |
|---|---|---|
| 詳細 | `GET /v1/tickets/:id` | 担当者だけが `id`、`title`、`status` を読める。制限行と他テナントは拒否 |
| 一覧 | `GET /v1/tickets` | 詳細と同じ可視範囲。終端では次のcursorを省略 |
| 更新 | `PATCH /v1/tickets/:id` | 項目権限と期待版を確認し、業務行、受領証、成功監査を同時に確定 |
| 受領証照会 | `GET /v1/operations/:id` と `GET /v1/operations?operationId=…` | どちらも受領証だけを返す。再送でも同一の操作を二重に確定しない |

旧セッション経路は[回帰試験用のホスト](test/fixture-host.mjs)に隔離した。PAP・所属管理・監査配送などの試験で使用し、統合経路には登録しない。[撤回時](../../docs/measurements/V2-26-cleanup.md)は対象の受付を止め、受領証と監査配送を維持する。実データ、実際のID基盤や監査基盤を接続しない。
