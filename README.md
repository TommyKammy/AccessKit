# AccessKit

成熟したOSSを組み合わせ、企業向けアプリケーションに必要な認可・データ保護・セキュリティ制御を統一された契約で提供する、軽量な組み込み型セキュリティ基盤。

> **開発状況**　参照ホストで認可・データ保護・監査配送を検証し、PostgreSQL 上で既存ホストと認可を併用する参照実装を開発しています。実ホストでの観察対象・期間と二重認可への切替は PO が判断します。公開パッケージと安定 API は準備中です。

- [既存ホスト適用を優先した判断](docs/measurements/DOC-01-fit-gap-review.md)
- [参照ホストの I1 受入記録](docs/measurements/I1-09-retraced-real.md)
- [PostgreSQL の検証記録](docs/measurements/I3-02a-shadow-and-dual.md) と [移行条件・項目開示の契約](docs/adr/ADR-054-shadow-evaluation-and-dual-enforcement.md)

- 設計（凍結）: [docs/plan/v0.1/](docs/plan/v0.1/README.md)
- ADR: [docs/adr/](docs/adr/README.md)
- G0の記録: [docs/measurements/](docs/measurements/G0-05-gate-report.md)
- 作業規約: [AGENTS.md](AGENTS.md)

## 一つのAccessKitへの統合

[開発方針](docs/adr/ADR-062-one-accesskit.md)に基づき、従来の実装（v1）にv2の契約・保護機能を段階的に統合します。Ticketの詳細・一覧・更新の比較結果を基に、[ADR-063](docs/adr/ADR-063-integrated-ticket-contract.md)で[統合契約](docs/plan/v2-05/ticket-contract.md)を採用しました。[V2-06の詳細取得](docs/measurements/V2-06-ticket-detail.md)は、専用の合成ホストで本人担当の行だけを認可し、3項目の保護と決定監査を確認しています。[V2-07の一覧](docs/measurements/V2-07-ticket-list.md)では、一時PostgreSQL上で同じ詳細と全ページを照合し、途中の失効や検査失敗でページと続きの発行を取り消すことを確認しました。

[V2-08の更新・受領証照会](docs/measurements/V2-08-ticket-write.md)では、SQLiteとPostgreSQLで、更新後の認可・保護、受領証と成功監査の同時確定、応答喪失後の照合を確認しました。

V2-04〜08のレビュー結果と修正記録を次にまとめています。

- [版競合、操作ID照会、並行読取、監査配送、封印後の応答処理](docs/measurements/V2-04-08-review-fixes.md)
- [一覧カーソルの保存期間、詳細取得の締切、並行配送、停止後の再試行と通知](docs/measurements/V2-04-08-review-fixes-2.md)
- [同期処理でタイマーが遅れた場合の締切と、DBのロック待ち後の配送リース](docs/measurements/V2-04-08-review-fixes-3.md)
- [PATCHの待機中・確定前の締切と、確定後の受領証照合](docs/measurements/V2-04-08-review-fixes-4.md)

[PR #105](https://github.com/TommyKammy/AccessKit/pull/105) で上記の変更を統合しました。[ADR-064](docs/adr/ADR-064-first-release-policy.md) と[初回リリース計画](docs/plan/first-release.md) では、公開候補を作る前に製品を一つのworkspaceにまとめ、`v2/` を廃止する手順を示しています。初回版は0.1.0（Developer Preview）を予定しています。[ADR-065](docs/adr/ADR-065-unified-architecture.md) と[移植対応表](docs/plan/v2-10/migration-map.md) で、各機能の移植先と削除前に確認する試験を整理しました。パッケージ公開と実ホストの切替は別途POが判断します。

[ADR-066](docs/adr/ADR-066-public-api.md) と[公開API仕様](docs/plan/v2-11/public-api.md) に、HTTP経路とホストの責任をまとめました。[Ticketの組込み例](test/consumer/ticket-http.ts) は[配布物の利用側試験](docs/measurements/V2-11-public-api.md)で確認しています。

[ADR-067](docs/adr/ADR-067-runtime-support.md) では、統合後の参照構成にNode 26.13.0以降の26系とPostgreSQL 17.12以降の17系を採用しました。[実行環境別の検証表](docs/plan/v2-12/runtime-matrix.md) と[ローカル検証結果](docs/measurements/V2-12-runtime.md) に、Web標準で使う部品とホスト側の検証範囲をまとめました。

初回版はMCPと代理実行を提供しません。[ADR-068](docs/adr/ADR-068-deferred-mcp-delegation.md) と[保存表](docs/plan/v2-13/deferred-mcp.md) に、本人HTTPに残す試験、旧設計の復元方法、再開前の判断事項をまとめました。

[V2-14の契約生成](docs/plan/v2-14/contract.md) では、ルートの `@accesskit/contract` でTicketの読取3項目と変更2項目を定義します。[検証記録](docs/measurements/V2-14-contract.md) に、旧workspaceを除いた再生成、独立した期待表との照合、実行用バンドルへの混入検査をまとめました。

[V2-15の認可統合](docs/plan/v2-15/authorization.md) では、実体判定と一覧計画が同じ主体の検証と候補ルールの選択を使います。[検証記録](docs/measurements/V2-15-authorization.md) に、独立した期待値と実PostgreSQLの行集合の照合、処理中に所属や担当が変わった場合の結果をまとめました。

[V2-16の保護処理](docs/measurements/V2-16-protection.md) では、詳細・一覧・更新応答の投影から封印までを `protector-json` に集約しました。[ADR-069](docs/adr/ADR-069-structured-read-protection.md) に基づき、生成契約を指定した読取で[ネスト・配列と部分マスク](docs/plan/v2-16/protection.md)を利用できます。

[V2-23で移した試験](docs/plan/v2-23/migration.md)は旧構成を外した環境で[検証済み](docs/measurements/V2-23-migration.md)です。本人HTTPの生成2,000件と実列・障害の試験は `pnpm run test:gate` で実行できます。実PresidioでのTicket結合試験は `pnpm run test:ticket` です。

[V2-22の保証照合表](docs/plan/v2-22/guarantees.md)で、初回版に引き継ぐ保証と対象外の機能を整理しました。[検証結果](docs/measurements/V2-22-guarantees.md)に基づき、依存・CIの統合と撤回確認が済むまで旧構成を維持します。

[V2-21のProject](docs/plan/v2-21/project.md)は、Ticketと同じ公開APIを使う第2資源です。請求コードの機密化が詳細・一覧・更新・再送・監査に反映されることを、[実tarballとPostgreSQLで検証しました](docs/measurements/V2-21-project.md)。

[V2-20のTicket参照ホスト](examples/reference-host/README.md)には契約生成、設定、PostgreSQLの初期化、HTTPと監査配送の実装があります。設計文書や旧workspaceがない環境で製品のtarballを使い、[4操作と監査配送を検証しました](docs/measurements/V2-20-ticket-host.md)。

[V2-19の取引と監査](docs/plan/v2-19/db-and-audit.md)では、Ticketの更新と同じ取引で成功監査の挿入件数と受領証の内容を確認します。確定応答を失った場合の照合と、配送を再開した場合の重複排除を[PostgreSQLで検証しました](docs/measurements/V2-19-db-and-audit.md)。

[V2-18の強制処理](docs/plan/v2-18/enforcement.md) では、Ticketの詳細・一覧・更新・受領証照会で要求の期限を共有し、更新後の応答を取引内で一度だけ保護します。[ADR-070](docs/adr/ADR-070-private-route-registration.md) により、経路を組み立てる関数は `@accesskit/gateway/facade` から読み込みます。登録処理はGateway内部に限定し、[配布物から検証](docs/measurements/V2-18-enforcement.md)しました。

[V2-17のDLP検証](docs/measurements/V2-17-dlp.md) では、ルートの `pnpm run test:presidio` で専用のローカル環境を起動し、実サービスの起動直後、検出、障害時の応答を確認します。[検証用アダプター](docs/plan/v2-17/dlp.md) は配布対象外です。Presidio連携の対象は検証済みの英語に限ります。

[ADR-061](docs/adr/ADR-061-staged-v2-integration.md) に沿って、[v2](v2/README.md) は専用のworkspaceとCIで検証します。[V2-24](docs/plan/v2-24/workspace.md)で製品13単位と参照ホストの開発をルートに集約しました。以下の手順はこの統合版用です。移植元のv2は比較用に残し、製品の依存・配布・起動経路から分離しています。[V2-03の検証記録](docs/measurements/V2-03-workspace.md) に同居の確認範囲と保留事項をまとめています。[V2-04の参照比較](docs/measurements/V2-04-reference-comparison.md)ではTicketの行認可・投影・更新・失効の差を確認しました。

## 開発

Node 26.13.0以上の26系、pnpm 12.23.0。依存のlifecycle scriptは実行しない（ADR-019）。実tarballの配布試験は[審査済みの利用側lock](docs/measurements/V2-24-workspace.md)を使う。更新は[再審査手順](docs/plan/v2-24/workspace.md)に従う。

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm test   # build、契約との型一致、生成validatorとTicket契約の同一性、依存境界、node:test（単体・契約・property）
pnpm run package:check   # 古いbuild出力を消して再build。実tarballを空のconsumerへinstallし、実行・型検査・bundle（gzip予算、混入）を確認
pnpm run package:check -- --ticket-postgres   # 専用PostgreSQLで配布物からTicketとProjectの実HTTPと監査配送を確認
pnpm run bench   # 性能・memoryのGate（08 §2）。独立3 run・warm測定1000回で予算を判定（`--raw <file>`でraw samplesを保存）
pnpm run build:project      # Projectの現行分類から参照ホスト用JSONを再生成
pnpm run build:ticket       # Ticketの参照ホスト用JSONを再生成。期待表は手動で管理する
pnpm run build:validators   # 凍結Schemaからvalidatorを再生成（ADR-021。生成物はコミットする）
```

パッケージ:

- `packages/core`（`@accesskit/core`）: 契約の型、`compilePolicy`、`authorize`、`describeAction`（ADR-025）。外部依存0。
- `packages/provider-casl`（`@accesskit/provider-casl`）: CASLを使う`RuleMatchProvider`（ADR-001）。
- `packages/protector-json`（`@accesskit/protector-json`、D1-01〜D1-03）: 平坦DTOの許可リスト投影`projectRead`、出力schema、保護profile（固定文字列mask・remove・block）と確定bytesの`protectRead`、write DTOの検証`validateWrite`と入力schema（ADR-005、ADR-025、ADR-026、ADR-027）。外部依存0、coreはpeer。
- `packages/enforcement`（`@accesskit/enforcement`、E1-01〜E1-03）: 認可・投影・保護・ホストのreadまたはguarded commandを04 §4の順に合成する`enforceRead`・`enforceWrite`。配送できるのは確定bytesだけ（ADR-028）。リクエストのAbortSignal（cancel・期限）で遅れた結果を採用せず、最終チェックで判定のepoch・versionの変化を見つけたら1回だけ読み直す。最新の実行だけが結果を適用する`createOwner`（ADR-029）。すべての結果に、ID・原文・値のないevidenceを付け、任意の`MetricsPort`へ運用指標を送る（ADR-018、ADR-030）。外部依存0、coreとprotector-jsonはpeer。
- [`examples/reference-host`](examples/reference-host/README.md)（private）にはTicket・Projectの統合例と従来のI0・I1検証用実装がある。統合例はPostgreSQLで4操作を実行する。以下の説明は従来のSQLite検証用実装に対応する。主体・membership・roleもDBに置き、主体のsnapshotはtenantごとに1文で作る。sessionは1つのtenantに束縛し、epochはDBのtriggerが進める（I1-01、ADR-032）。製品パッケージではない。GETは`enforceRead`で処理し、応答の本文は確定bytesだけ（D1-01・D1-02・E1-01）。リクエストごとに切断と期限のsignalを渡し、最終チェックでpolicy・epoch・version・sessionを比べる（E1-02）。ログは実行のevidenceで、任意の`metrics`に指標を送る（E1-03）。`test/gate.test.mjs`はD1/E1 Gateの負の試験（全主体×全行×3 profile×注入した障害を実HTTPで送り、手で書いたpolicyのモデルとlibraryの両方と照合。E1-04）。

試験は各パッケージの`test/`と、ルートの`test/`（`support/`: fixture・参照provider・参照評価器・生成器、`property/`: fast-checkのproperty試験、`consumer/`: tarball consumerの中身、`scripts/`: scriptの試験）にある。ランダムな試験のseedと件数は`AK_SEED`（既定20261203）と`AK_RUNS`（既定2000）で変えられる。[統合CI](docs/plan/v2-25/ci.md)は旧3ディレクトリを除外し、通常・夜間と移植元のseedで検証する。配布試験は実tarballの同じ利用例をNodeとworkerdで実行する。[V2-25の検証記録](docs/measurements/V2-25-ci.md)に旧CIとの対応と未確認項目を記載した。

`poc/g0/`はG0の検証用コード（凍結、別のpnpm root）で、製品パッケージからは参照しない。

License: [MIT](LICENSE)
