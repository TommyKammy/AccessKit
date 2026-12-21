# V2-12　実行環境別の検証表

[ADR-067](../../adr/ADR-067-runtime-support.md)の付属資料。2026-12-21 JST、POが提案どおり採択した。第1・2節は統合後の受入条件、第3節は現在のCIとの対応を示す。実施結果は[検証記録](../../measurements/V2-12-runtime.md)に分けた。

## 1. 初回の基準構成

| 項目 | 基準 | 対応範囲 |
|---|---|---|
| ホスト | Linux x64、CIは `ubuntu-24.04`、Node.js `>=26.13.0 <27` | ESM、NodeNext。macOS arm64はローカル確認。[CI-01](../../measurements/CI-01-linux-only.md)に従いLinux以外とLinux arm64をCI保証に含めない |
| 開発と配布検査 | pnpm 12.23.0、ルートのTypeScript 6.0.3、esbuild 0.28.2 | CIのツール版。利用アプリにビルドツールの同一版を要求しない。生成した型は厳格な利用側設定で `skipLibCheck: false` |
| Web標準 | workerd `1.20261203.1`、`compatibility_date` は `2026-12-03`、`compatibility_flags: []` | 互換機能を有効にせず、同じ利用側例をNodeとworkerdで実行。Nodeのリスナー、Secretlint、DB接続は含めない |
| DB | PostgreSQL 17系、最低17.12、UTF-8。Kysely 0.29.9、`pg` 8.23.1 | Kyselyは単一のホストpeer。`pg` は参照ホストと試験用。起動時にDB版、列対応、RLS、権限、cursor・outbox表を照合。IDの順序は `COLLATE "C"` |
| 外部検査 | [ルートのComposeで固定した](../../../integration/presidio/compose.yml)Analyzer・Anonymizerを専用プロジェクトで使用 | ローカルの実サービス。英語の検証範囲に限る。必須検査の期限は300ms。日本語・混在文とadapter配布は今回の対象外 |

Node・PGの下限は試験した組合せから定めた。運用には審査した保守更新版を使う。ツールやpeerの更新は[ADR-019](../../adr/ADR-019-supply-chain-install-policy.md)とRELの再審査を通す。PGはイメージのタグだけで判断せず、digestとサーバーが報告する版を確認する。

### パッケージごとの実行境界

[ADR-065の移植対応表](../v2-10/migration-map.md)の13単位（[ADR-070](../../adr/ADR-070-private-route-registration.md)反映後）と条件付き1単位を以下に割り当てる。[V2-25のWeb試験](../v2-25/ci.md)で表の3群9単位を同じ利用側から実行する。各パッケージの全APIは対象に含めていない。

| 実行場所 | パッケージ | 禁止事項と確認点 |
|---|---|---|
| 生成専用 | `contract` | TypeBoxで生成し、生成物だけを実行側に渡す。実行用bundleに定義器を含めない。生成結果と独立fixtureを照合 |
| Web標準の判定・保護 | `core`, `provider-casl`, `protector-json`, `enforcement` | Node組込み禁止。認可・拒否、権限版、投影、必須検査、封印、取消を実行確認。DBや時刻は呼出元が供給 |
| Web標準の入出力 | `identity-jose`, `gateway`（`gateway/facade` を含む） | Web Crypto、Request/Response、AbortSignal、タイマーの使用箇所を限定。鍵取得や上流fetch、時計は注入。本人の認証、拒否と中断、応答の非改変を確認 |
| Web標準の検査・監査 | `dlp`, `dlp-detectors`, `audit` | 固定検査器とイベント検証を実行。メール・電話の検出と位置、必須検査失敗、監査エラーを確認。識別子を診断に出さない |
| Node専用の検査 | `dlp-secretlint` | `@secretlint/core` の実行依存を隔離し、登録・検出・期限をNodeで試験。Web用bundleに含めない |
| PostgreSQLアダプタ | `plan-kysely`, `audit-kysely` | Node組込みを含まないbundleを検査。実DB試験はNodeホストで実施。ドライバやコネクションプールをライブラリに含めない |
| 個別承認が条件 | `dlp-presidio` | 導入する場合は注入したfetchで通信。未承認時もホスト側で実サービス試験を維持。外部の応答を直接送信しない |

`examples/reference-host` の `node:http`、`node:async_hooks`、`node:sqlite`、`@hono/node-server` はホスト層に限定する。Web標準の部品だけでTicketの全条件を満たせない場合は、その環境でTicket経路を提供しない。

## 2. 統合後のCIと公開候補

全行で同じ候補コミット・製品lock・対応する利用側lockとtarballを使う。PR、mainへのpush、手動実行を対象とし、夜間と公開候補では下記の追加条件を適用する。GitHub Actionsは審査済みコミットで固定し、読取専用権限とする。`pnpm install --frozen-lockfile --ignore-scripts`、外部版固定、14日ルールを維持する。

| 検査 | 環境と頻度 | 合格条件 |
|---|---|---|
| 型・生成・単体・依存 | Node 26.13.0、毎回 | 型、生成物の一致、循環・依存方向・組込みAPI、単体・契約・property、監査。ルートのseed 20261203、通常2,000回・夜間20,000回。移植元のseed 20261220、500回の試験と固定反例も保持 |
| 利用側の型・実行 | Node 26.13.0、毎回 | 空の利用側から実tarballだけで公開入口と型を解決。公開一覧外の内部API・試験用機能・fixtureの混入なし。Node専用とそれ以外のbundleを分けて検査 |
| Web互換性 | 上記Nodeとworkerd、毎回 | 同じ入力と独立した期待値を使い、上表のWeb標準の各群を利用側で実行。ブラウザ向けbundleの依存と実行結果を両方確認。Node互換フラグによる補完は禁止 |
| DBとHTTP | Node 26.13.0 × PG 17.12、毎回 | 実HTTP・使い捨てPGで行集合の一致、RLS、失効、ロック、期限、cursor、更新・監査の原子性、再送、未配送の引継ぎ、接続終了を検証 |
| 実検査と契約Gate | 同じNode・PGと実Presidio、毎回 | 起動直後の5条件、英語の検出、障害・中断、詳細・一覧・PATCHと受領証、固定・生成負例2,000件以上、単一ソースの変更伝播を確認。検査不能時の原文返却0 |
| 性能とメモリ | 固定Node、毎回。正式な比較は公開候補で実施 | ルートの `bench` と `bench:dlp` を維持。正式比較は[ADR-064第4節](../../adr/ADR-064-first-release-policy.md)に従い、基準と候補の環境を揃えて測る。追加の性能追求は保留 |
| 保守更新と配布 | 版の更新PR・夜間・公開候補 | 最低版と採用版が異なる場合はNodeとPGの各版の組合せを重複なく検証。DB非依存の検査はNode版ごとに1回。公開候補はクリーン環境でQuickstart、監査・SBOM・ライセンス・独立レビューを追加 |

テスト用DBは一時認証情報、loopback、専用の識別子と一時ストレージで隔離し、自分の環境だけを終了する。未起動や隔離の失敗では処理を止める。CIの失敗を無条件の再実行で上書きしない。不合格はNO-GO、他に不合格がなく必要な証拠が欠けた場合はINCOMPLETEとする。

## 3. 移植中のCIから引き継ぐもの

| 移植時のworkflow | 移植時の組合せ | 置換前に必要な証拠 |
|---|---|---|
| [CI](../../../.github/workflows/ci.yml) | Node 26.13.0、PG 17.12、ルートlock、通常・夜間 | 型・境界・生成物、実PG、利用側、性能・メモリとDLP予算、監査を引き継ぐ。V2-17で[実Presidioの起動5条件と障害試験](../../measurements/V2-17-dlp.md)を追加 |
| [AccessKit v2](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/.github/workflows/accesskit-v2.yml) | 独立checkout、Node 22.12.0、TS 5.9.3、PG 16.16、Presidio、workerd、v2専用lock | 生成・判定・障害・Gate・起動試験をルートで再現する。PG 16の結果だけでPG 17を合格にしない。MCPと代理実行の保存・再開条件はV2-13で整理 |
| [Ticket参照比較](https://github.com/TommyKammy/AccessKit/blob/9850755339f683d0b215df9140daa8967ff78667/.github/workflows/reference-comparison.yml#L46-L55) | v2を22.12.0でビルド後、26.13.0でルートのビルドと比較・結合試験を実行。実Presidioを使う詳細試験はSQLite、一覧・更新試験はPG 17 | 仕様差と障害の期待値を保存。統合後は生成器を含む単一workspaceでTicket全経路と第2資源を検証。PG 17の詳細経路はV2-17の起動試験でも実HTTPと実Presidioを組み合わせて照合 |

V2-22・23で保証と試験を対応付け、[V2-24で設定と製品lockを統合](../v2-24/workspace.md)した。[利用側3構成の実行結果](../../measurements/V2-24-workspace.md)を基に、[V2-25の対応表](../v2-25/ci.md)と[検証結果](../../measurements/V2-25-ci.md)に各検査の統合先と保留理由を記録した。[V2-26](../../measurements/V2-26-cleanup.md)で旧2本を撤去し、統合CIに集約した。
