# 開発・検証ガイド

[概要](../README.md) · [Quickstart](quickstart.md) · [APIガイド](api/README.md) · [Ticket HTTP API](api/ticket.md) · [保護の限界と障害対応](security-guide.md) · [セキュリティ報告](../SECURITY.md) · [参照ホスト](../examples/reference-host/README.md) · [初回リリース計画](plan/first-release.md) · [過去の検証記録](history/README.md)

## 1. 新規チェックアウトで始める

全コマンドをリポジトリのルートで実行します。通常試験では性能原票の照合に Python 3（`python3`、標準ライブラリのみ）も使います。通常のビルドや試験に Git 履歴、旧 workspace、別リポジトリは不要です。[検証基準](plan/v2-12/runtime-matrix.md)は Linux x64、Node.js 26.13.0、pnpm 12.23.0 です。macOS arm64 はローカル検証の対象です。

最初の依存取得は [README](../README.md) の手順に従います。`pnpm run quickstart` と `pnpm run package:check` はビルド出力を消してから再生成するので、同じ作業ディレクトリでは順に実行します。審査済みの依存をキャッシュ済みの場合は次の手順でオフライン検査ができます。利用側の依存も必要です。キャッシュ不足で失敗した場合は [lock の審査手順](plan/v2-24/workspace.md)を確認し、固定版やインストール時の制約を維持してください。

```bash
set -e
pnpm install --offline --frozen-lockfile --ignore-scripts
pnpm run build
pnpm run check:generated
AK_SEED=20261203 AK_RUNS=2000 pnpm run test
pnpm run package:check -- --offline
```

`check:generated` は保存版と照合します。定義を意図的に変更したときだけ、該当する `pnpm run build:ticket`、`pnpm run build:project`、`pnpm run build:validators` を実行し、差分と独立した期待値を確認します。凍結した [v0.1 パック](plan/v0.1/README.md) は変更しません。

## 2. 実サービスで確認する

Docker と Compose、Python 3、[CI と同じ PostgreSQL 17.12](../.github/workflows/ci.yml) と [Presidio 2イメージ](../integration/presidio/compose.yml)が必要です。下の手順は固定イメージがローカルにあることを確認してから進みます。イメージを取得する場合は各定義の digest を使います。専用ランナーが合成データと一時サービスを準備し、終了時に片付けます。共有 DB や既存の Compose プロジェクトを指定しないでください。

```bash
set -e
unset DATABASE_URL RUN_LIVE_PRESIDIO
docker image inspect postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9 >/dev/null
docker compose version
for image in $(awk '/image: / {print $2}' integration/presidio/compose.yml); do
  docker image inspect "$image" >/dev/null
done
AK_SEED=20261203 AK_RUNS=2000 pnpm run test:postgres
pnpm run test:presidio
pnpm run test:ticket
```

- `test:postgres` は一時 DB で行集合、失効・競合、更新と監査を検査します。続く別クラスタの Gate で固定19件、生成2,000件以上、分類変更と障害を確認します。[DEL-06 の代理下書き](measurements/DEL-06-delegated-draft.md)と[DEL-07 の代理一覧・検索・集計](measurements/DEL-07-delegated-list.md)も同じランナーで、それぞれ専用の DB を使って検査します。Gate 単独の入口は `pnpm run test:gate` です。
- [DEL-08 の移行・停止試験](measurements/DEL-08-delegated-migration.md)は、入口・キューと観察の合成例を `test`、停止後の台帳・監査・カーソルの照合を `test:postgres` で実行します。実ホストの観察や切替は行いません。
- [DEL-01〜08 の独立レビュー後の修正](measurements/DEL-01-08-review-fixes.md)では、失効後に元の値を復元する試験と拒否記録の照合を通常・PG 試験に、非公開判定器の純粋性と依存の検査を通常試験に追加しました。
- [再レビュー後の修正 R-04〜R-07](measurements/DEL-01-08-r04-r07.md)では、案件の属性復元と拒否理由の照合を PG 試験に、読取の再実行と失効時の停止を通常試験に追加しました。
- [R-07 の残件と R-08〜R-11 の修正](measurements/DEL-01-08-r07-r11.md)では、確定後の再送、代理キューの拒否記録、一時障害と失効の区別、両主体の必須拒否、消費後の送出停止を検査します。
- [R-09・R-11 の残件と R-12 の修正](measurements/DEL-01-08-r09-r11-r12.md)では、一件読取で現行情報の不備と失効を区別し、許可項目が減った場合の送出停止と実行障害の記録を検査します。
- `test:presidio` は起動・再起動5条件の最初の一覧と詳細、検出・未検出、期限・停止と Project の更新取消を調べます。`test:ticket` は詳細、一覧、更新の実検査、停止時の取消、再送と配送を確認します。
- 起動・隔離に失敗したらそこで中止します。試験の再実行で最初の失敗を消さず、対象、条件、失敗・省略を[検証記録](measurements/)に残します。

## 3. 配布物を比較する

[参照例の利用側試験](../test/consumer/ticket.mjs)では、認証に合成の署名鍵を使います。検査と監査受信先は試験用です。実 Presidio の検証は前節に分けています。両方の梱包処理がビルド出力を消すので、同じ作業ツリーで並列に実行しないでください。

```bash
set -e
reports=$(mktemp -d)
pnpm run package:check -- --offline --release-dir "$reports/standard" --json "$reports/standard.json"
pnpm run package:check -- --offline --ticket-postgres --release-dir "$reports/postgres" --json "$reports/postgres.json"
node scripts/check-distribution.mjs "$reports/standard.json" "$reports/postgres.json"
cmp "$reports/standard/distribution.cdx.json" "$reports/postgres/distribution.cdx.json"
cmp "$reports/standard/NOTICE" NOTICE
pnpm run sbom:workspace -- "$reports/workspace.cdx.json"
```

[照合処理](../scripts/check-distribution.mjs)は13配布物と利用側3構成を照合します。標準と PG 付きの両方で、他の試験ファイルを置く前に [Quickstart](quickstart.md) の型検査、許可・拒否、設定エラーと自由文の置換を確認します。両方の JSON で `consumer.quickstart` が `ok` であることが必要です。PG 付きでは Ticket と Project の実 HTTP、分類変更、監査配送まで検証し、[Ticket HTTP API](api/ticket.md) のJSON例も実際の要求・応答と照合します。

**配布用と開発用のSBOM**　[配布用](measurements/REL-06-distribution.cdx.json)は導入した13製品から依存とpeerをたどり、各梱包のハッシュを記録します。ホストだけの依存や開発ツールを含めません。`sbom:workspace` はローカルに導入した開発環境の検査用です。公開候補を作るときは毎回その候補から再生成してください。

通常の配布検査でも、両構成で生成した配布用SBOMと[NOTICE](../NOTICE)のハッシュを照合し、NOTICEが保存版と違えば失敗します。`--release-dir` は審査用ファイルを新しいディレクトリに保存します。差が出たら[依存審査](plan/v2-24/workspace.md)と[権利表示](measurements/REL-06-dependencies.md)を確認し、変更理由と対象を記録してください。出力だけで審査済みとは扱いません。

### 公開候補を確認する

[公開候補の作成・中止手順](plan/rel-07/publication.md)では通常検査の後、[許可した13件](../release/preview.json)を一時領域で梱包して両構成から再検証します。候補形式のtarballは公開設定を含むので、通常の試験用アーカイブと分けて保管してください。元のworkspaceは非公開のままです。

公開途中で応答が途切れたら再送を止め、[中断・誤配布と監査配送の復旧手順](plan/rel-08/recovery.md)で保存した候補と反映先を照合してください。

## 4. CI と同じ条件を選ぶ

[統合 CI](plan/v2-25/ci.md) は型・単体、PG、実サービス、配布、性能予算、依存監査の6ジョブと集約チェックで構成します。通常の試験と PG 試験では追加で `AK_SEED=20261220 AK_RUNS=500` を使います。夜間の主系列は `AK_SEED=20261203 AK_RUNS=20000` です。依存監査の `pnpm audit` は外部接続を伴います。

既定の予算検査は単独の作業環境で順に実行します。過去の比較実証や公開候補の[正式評価](plan/v2-23/migration.md)とは別に記録します。

```bash
pnpm run bench
pnpm run bench:dlp
```

## 5. 変更箇所から仕様を探す

| 目的 | 実装と判断の根拠 |
|---|---|
| HTTP を組み込む | [公開 API](plan/v2-11/public-api.md)・[Gateway と Facade](plan/v2-18/enforcement.md)・[経路登録](adr/ADR-070-private-route-registration.md) |
| 資源を定義する | [契約生成](plan/v2-14/contract.md)・[Ticket の操作別契約](plan/v2-05/ticket-contract.md)・[Project の追加例](plan/v2-21/project.md) |
| 許可と応答を検査する | [認可と一覧](plan/v2-15/authorization.md)・[構造化読取](plan/v2-16/protection.md)・[必須 DLP](plan/v2-17/dlp.md) |
| DB と監査を扱う | [取引・受領証・配送](plan/v2-19/db-and-audit.md)・[撤回試験](measurements/V2-26-cleanup.md) |
| 変更の影響を確認する | [保証照合表](plan/v2-22/guarantees.md)・[製品依存と配布検査](plan/v2-24/workspace.md)・[作業規約](../AGENTS.md) |
