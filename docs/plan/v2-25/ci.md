# V2-25　統合版CIと旧検査の引継ぎ

[ADR-067](../../adr/ADR-067-runtime-support.md)と[実行環境別の検証表](../v2-12/runtime-matrix.md)に従う。[ローカル検証記録](../../measurements/V2-25-ci.md)とGitHub上の判定を分ける。

## 統合版の実行

[CI](../../../.github/workflows/ci.yml)はPR、mainへのpush、手動実行、毎日18時17分UTCに実行する。手動実行の `nightly` を選ぶと夜間と同じ件数になる。Linux x64、Ubuntu 24.04、Node 26.13.0、pnpm 12.23.0。最低版と採用版が同一のためバージョンの組合せは1通り。更新で異なる場合は検証表第2節に従って両版を追加する。

各製品ジョブは全体をcheckoutし、旧3パス、旧ホスト入口、専用workflow 2本の不在とコミットを確認する。Actionsは既存のコミットで固定、権限はcontentsの読取だけ。製品・利用側のlockとworkflowのSHA-256を記録し、凍結インストールする。ジョブ間で作業ディレクトリ、依存キャッシュ、DB、ビルド出力を共有しない。

| ジョブ | 検査と判定 |
|---|---|
| unit | `pnpm run test` で型、生成物、依存境界、単体、契約、property、集計の回帰。旧seedも実行 |
| postgres | `pnpm run test:postgres` で実PGと別クラスタのGate。RLS・一覧同値性、失効・並行更新、受領証・outbox、実列の分類変更、固定19件と生成判定。旧seedも実行 |
| services | `pnpm run test:presidio` と `pnpm run test:ticket`。起動5条件は試行開始前と結果確認後にStep Summaryへ追記。最初のリクエストを再試行しない。Ticketの詳細はSQLiteも使用し、起動時の詳細、一覧、PATCH、ProjectはPGで確認 |
| distribution | 通常・PG付きの両方で `pnpm run package:check`。実tarball、[Quickstart](../../quickstart.md)の許可・拒否・設定失敗、型、Gateway単独、bundle、Web動作、Ticket・Projectを検証。[照合処理](../../../scripts/check-distribution.mjs)で13個のtarball、共通のGateway用lock、[配布用SBOMとNOTICE](../../measurements/REL-06-dependencies.md)のSHA-256が一致し、両方の審査値・実行結果が揃うことを要求。[REL-07](../rel-07/publication.md)以降は通常梱包を先に確認し、[利用側3構成のlock案](../v2-24/workspace.md)を生成して公開日の検査に必要なメタデータを準備する。案は導入せず審査済みテンプレートとの一致を要求する。その後、通常梱包と同じ2構成で公開候補をオフライン検証する。照合は通常版と候補版で分け、候補の実ファイルも検査する。CIからの公開は行わない |
| budgets | `pnpm run bench` と `pnpm run bench:dlp`。性能・メモリ、必須検査の期限と予算を維持。正式な比較は公開候補で実施 |
| audit | `pnpm run sbom:workspace` でランナーに導入した依存のCycloneDXを生成し、`pnpm audit` を実行。公開対象の権利表示・SBOMはdistributionで別に照合 |

`verify (ubuntu-24.04)` は従来のチェック名を維持する集約ジョブ。6ジョブは他ジョブの失敗で打ち切らず、集約ではmatrixの結果が `success` の場合だけ成功する。DBが必要な3ジョブは同じdigestを取得する。[PGランナー](../../../packages/plan-kysely/test/run-postgres.mjs)が接続先をloopbackに絞り、専用の一時DBで実サーバーの版と文字コードを照合する。ローカルの再現時も共用DBを指定しない。

### Web標準の対象

[同一の利用側試験](../../../test/consumer/web.mjs)をNodeのESMで実行し、さらに同一のブラウザ向けbundleをNodeとworkerdで実行する。[実行器](../../../scripts/web-check.mjs)が利用側にコピーした合成IdPで有効・期限切れのES256トークンを一度だけ生成する。公開鍵、固定時計、凍結fixtureを共用し、鍵取得は注入したfetchで完結する。秘密鍵と署名処理はbundle外。workerdは `1.20261203.1`、互換日 `2026-12-03`、互換フラグなし。

- core、provider-casl、protector-json、enforcementで凍結32件の判定、権限版・資源版の最終確認、投影、封印した応答と取消を検査。
- identity-jose、gatewayとそのfacadeで本人認証、期限切れ、リクエスト中断、ETagと応答本文の一致を確認。
- dlp、dlp-detectors、auditでメールと電話の位置・マスク、必須検査器失敗、監査イベントの受理・未知項目拒否、拒否監査失敗を確認。
- bundle入力から9単位の過不足、利用側外への参照、Node用adapterや未承認の依存を検出する。生成器、Secretlint、PG接続と実Presidioはそれぞれ別の検査を使う。ブラウザ・クラウド環境全体の保証には広げない。

## 旧3本との対応

| 移植元 | 移植先・保留理由 |
|---|---|
| 従来のCI | 同じ4イベント、通常・夜間の設定と旧チェック名を維持。従来の検査を上記6ジョブに配分。新規の利用側比較とWeb試験をdistributionに追加 |
| [AccessKit v2](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/.github/workflows/accesskit-v2.yml)の型・単体・配布・監査 | unit、distribution、audit。Node 22と旧5パッケージの試験は移植元の再現用。MCP・委任は[ADR-068の再開条件](../v2-13/deferred-mcp.md)で別管理 |
| 同integration | servicesとpostgres。PG 16の隔離マーカー・DDLは旧DB固有。製品側では使い捨てPG 17、RLS、使い捨てサービス、初回応答、障害注入、監査と生成Gateを使う。英語を超える言語の保証は追加しない |
| [Ticket参照比較](https://github.com/TommyKammy/AccessKit/blob/e997cd51ee06c00a06bf88283c9eb51cd5f42267/.github/workflows/reference-comparison.yml) | 旧2ビルド比較は履歴再現用。[固定期待値・障害・観測の集計](../../../test/gate/reference.test.mjs)をunit、本人HTTPの実判定をpostgres、生成と実検査をservicesに移す。旧版の意図的な挙動差は[保証照合表](../v2-22/guarantees.md)に残す |

`AK_SEED=20261203`、`AK_RUNS=2000`（夜間は `20000`）。unitとpostgresは追加で `20261220` と `500` を指定する。各propertyは[既存の倍率](../../../test/support/runs.mjs)を使う。本人HTTPの生成Gateは最低2,000件。旧試験と新試験の件数は加算しない。

## 置換時の確認記録

V2-25時点で維持した旧2本と旧入口は、通常・夜間設定と検査結果を照合し、固定履歴からの復元と撤回を確認してから削除した。[V2-26の確認結果](../../measurements/V2-26-cleanup.md)には、同一ツリーでのGitHub Actions、M1〜M7の引継ぎ、削除後の試験を記録した。CIの通過だけでは公開、実ホスト観測、正式性能比較の判定を変更しない。
